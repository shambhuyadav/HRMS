// Notification rule configuration (FR-085, FR-061; BR-034; DF12; CI18). Rules and templates are versioned: a change is
// a new rule revision (and, for new wording, a new template revision) that takes effect only from its configured
// future date, ending the revision it supersedes at that instant, so exactly one revision of a rule is in force at any
// time and an event is never notified twice by one rule. Every change is audited with its reason.
//
// What a change may not do (each needs an owner decision the BRD leaves open, so the revision keeps the previous
// value): change the event, the channel (DF12: in-app only), the recipient selector (FR-061: recipients need owner
// approval), the retry ceiling, or the optional flag. New wording may use only the placeholders already approved for
// the template (minimal personal data). A mandatory rule cannot be switched off (FR-085: mandatory transaction alerts
// cannot be opted out unless the owner approves that policy).
//
// Reminder timing (FR-085 "configurable ... reminder timing"; FR-082; BR-031; docs/03 I-98, decided under owner delegation, 6 Nov 2026;
// 0320) is part of the revision: the rule named after a reminder event carries when that reminder occurs (catalogue.ts ReminderTiming),
// and a revision of that rule may change it, through the same independent publication as the wording, which is FR-061's approval of
// escalation times. The other rules of the event follow it. A published change moves the reminders still to come; one already sent
// keeps its occurrence key, so it is never sent again (reminders.ts).
//
// Email (0247) is not a change of a rule's channel: it is a separate EMAIL rule for the same event (proposeEmailRule), with its own
// template limited to state placeholders and checked wording (email-content.ts). An EMAIL rule may be switched off again.
//
// C6 "publication and mandatory notification settings require business owner approval" (0133): a revision is proposed, and comes into
// force only once someone other than its author publishes it, before its date; until then the revision in force keeps going and
// nothing ends it. A rejected revision is kept, with its reason, and never comes into force. Who holds the approval is the owner's to say.
import { writeAudit } from '../../audit/audit.js';
import type { Queryable } from '../../db/queryable.js';
import { HttpError, notFound } from '../../http/errors.js';
import { reassertAccess } from '../../http/guard.js';
import type { AccessGrant } from '../access/authorize.js';
import type { ReminderTiming } from './catalogue.js';
import { DEFAULT_EMAIL_BODY, DEFAULT_EMAIL_SUBJECT, emailContentRefusal, emailPlaceholdersOf, unapprovedEmailPlaceholder } from './email-content.js';

const PLACEHOLDER = /\{\{\s*([a-zA-Z][a-zA-Z0-9]*)\s*\}\}/g;

/** BR-044, DF12: email wording carries no figure, currency, percentage, account-like value or link (email-content.ts). */
function refuseEmailWording(subject: string | null, body: string) {
  const reason = emailContentRefusal(`${subject ?? ''}\n${body}`);
  if (reason) throw new HttpError(422, 'EMAIL_WORDING_NOT_ALLOWED', 'Email wording cannot contain amounts, percentages, account numbers, currency or links', { reason });
}

export interface RuleRevisionInput {
  expectedRevision: number;
  effectiveFrom: string;
  active?: boolean | undefined;
  subjectTemplate?: string | null | undefined;
  bodyTemplate?: string | undefined;
  /** I-98: only on a rule that carries this timing (APPROVAL_REMINDER, APPROVAL_ESCALATION). */
  waitBusinessDays?: number | undefined;
  /** I-98: only on CONFIRMATION_DUE; any order, a day named twice counts once. */
  leadDays?: number[] | undefined;
  /** I-98: only on CONFIRMATION_OVERDUE. */
  overdueEveryDays?: number | undefined;
  reason: string;
}

/**
 * Technical bounds of reminder timing (I-98; 0320 holds the same in the database): wide enough for any policy, never a business value.
 * The values in force are the rule revisions'; DF03 and DF11 give only the starting ones (catalogue.ts REMINDER_TIMING_START).
 */
export const TIMING_LIMITS = {
  waitBusinessDays: { min: 1, max: 30 },
  leadDays: { min: 0, max: 365 },
  leadDayCount: { min: 1, max: 10 },
  overdueEveryDays: { min: 1, max: 30 },
} as const;

/** A rule revision's reminder timing as stored (0320); null where the rule carries none of that kind. */
interface TimingColumns {
  wait_business_days: number | null;
  lead_days: number[] | null;
  overdue_every_days: number | null;
}

type TimingField = keyof ReminderTiming;

/** The timing a rule revision carries, if any: the database lets only the rule named after a timed event carry one, of its own kind. */
function carriedTiming(r: TimingColumns): TimingField | null {
  if (r.wait_business_days !== null) return 'waitBusinessDays';
  if (r.lead_days !== null) return 'leadDays';
  if (r.overdue_every_days !== null) return 'overdueEveryDays';
  return null;
}

function refuseOutOfRange(field: string, value: number, limit: { min: number; max: number }) {
  if (value < limit.min || value > limit.max) {
    throw new HttpError(422, 'TIMING_OUT_OF_RANGE', `The reminder timing must be between ${limit.min} and ${limit.max}`, { field, min: limit.min, max: limit.max });
  }
}

/** The timing of a new revision (I-98): what the change names, checked, else what the latest revision carries. */
function nextTiming(latest: TimingColumns, input: RuleRevisionInput): TimingColumns {
  const carried = carriedTiming(latest);
  const named: TimingField[] = [];
  if (input.waitBusinessDays !== undefined) named.push('waitBusinessDays');
  if (input.leadDays !== undefined) named.push('leadDays');
  if (input.overdueEveryDays !== undefined) named.push('overdueEveryDays');
  for (const field of named) {
    if (field !== carried) throw new HttpError(422, 'TIMING_NOT_APPLICABLE', 'This rule does not carry that reminder timing', { field, carried });
  }

  if (input.waitBusinessDays !== undefined) refuseOutOfRange('waitBusinessDays', input.waitBusinessDays, TIMING_LIMITS.waitBusinessDays);
  if (input.overdueEveryDays !== undefined) refuseOutOfRange('overdueEveryDays', input.overdueEveryDays, TIMING_LIMITS.overdueEveryDays);
  let leadDays = latest.lead_days;
  if (input.leadDays !== undefined) {
    // A set of days, stored largest first as the database requires (0320 hrms_reminder_lead_days_valid).
    leadDays = [...new Set(input.leadDays)].sort((a, b) => b - a);
    const count = TIMING_LIMITS.leadDayCount;
    if (leadDays.length < count.min || leadDays.length > count.max) {
      throw new HttpError(422, 'TIMING_OUT_OF_RANGE', `Name between ${count.min} and ${count.max} different days before the due date`, { field: 'leadDayCount', min: count.min, max: count.max });
    }
    for (const day of leadDays) refuseOutOfRange('leadDays', day, TIMING_LIMITS.leadDays);
  }
  return {
    wait_business_days: input.waitBusinessDays ?? latest.wait_business_days,
    lead_days: leadDays,
    overdue_every_days: input.overdueEveryDays ?? latest.overdue_every_days,
  };
}

function sameDays(a: number[] | null, b: number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((day, i) => day === b[i]);
}

function timingChanged(before: TimingColumns, after: TimingColumns): boolean {
  return before.wait_business_days !== after.wait_business_days || before.overdue_every_days !== after.overdue_every_days || !sameDays(before.lead_days, after.lead_days);
}

/** The timing as the API and the audit name it. */
const timingOf = (t: TimingColumns) => ({ waitBusinessDays: t.wait_business_days, leadDays: t.lead_days, overdueEveryDays: t.overdue_every_days });

/** Every revision of every rule in the company, with its template wording and whether it is in force. */
export async function listRules(db: Queryable, grant: AccessGrant, code?: string) {
  const rows = await db.query(
    `select r.id, r.code, r.revision, r.event_type as "eventType", r.channel, r.recipient_selector as "recipientSelector",
            r.optional_event as "optionalEvent", r.active, r.effective_from as "effectiveFrom", r.effective_to as "effectiveTo",
            r.retry_ceiling as "retryCeiling", r.template_code as "templateCode", r.template_revision as "templateRevision",
            r.wait_business_days as "waitBusinessDays", r.lead_days as "leadDays", r.overdue_every_days as "overdueEveryDays",
            t.subject_template as "subjectTemplate", t.body_template as "bodyTemplate", t.approved_placeholders as "approvedPlaceholders",
            r.proposal_reason as "proposalReason", r.decision_reason as "decisionReason",
            case when r.publication_state <> 'PUBLISHED' then r.publication_state
                 when r.effective_from > now() then 'SCHEDULED'
                 when r.effective_to is not null and r.effective_to <= now() then 'SUPERSEDED'
                 else 'IN_FORCE' end as status
       from notification_rule r join notification_template t on t.company_id = r.company_id and t.id = r.template_id
      where r.company_id = $1 and ($2::text is null or r.code = $2)
      order by r.code, r.revision`,
    [grant.companyId, code ?? null],
  );
  return { items: rows.rows };
}

function unapprovedPlaceholder(text: string, approved: readonly string[]): string | null {
  for (const m of text.matchAll(PLACEHOLDER)) if (!approved.includes(m[1]!)) return m[1]!;
  return null;
}

export async function reviseRule(tx: Queryable, grant: AccessGrant, code: string, input: RuleRevisionInput) {
  const revisions = (
    await tx.query<
      TimingColumns & {
        id: string;
        revision: number;
        event_type: string;
        channel: string;
        recipient_selector: string;
        template_id: string;
        template_code: string;
        template_revision: number;
        lead_minutes: number;
        retry_ceiling: number;
        optional_event: boolean;
        active: boolean;
        effective_from: Date;
        effective_to: Date | null;
        publication_state: string;
      }
    >(
      `select id, revision, event_type, channel, recipient_selector, template_id, template_code, template_revision, lead_minutes, retry_ceiling,
              optional_event, active, effective_from, effective_to, publication_state, wait_business_days, lead_days, overdue_every_days
         from notification_rule where company_id = $1 and code = $2 order by revision desc for update`,
      [grant.companyId, code],
    )
  ).rows;
  await reassertAccess(tx, grant, 'notification', 'manage_rules', ['operational']);
  // A rejected revision was never part of the rule's history in force: the next change builds on what came before it.
  const latest = revisions.find((r) => r.publication_state !== 'REJECTED');
  if (!latest) throw notFound();
  if (latest.publication_state === 'PROPOSED') throw new HttpError(409, 'REVISION_PENDING', 'A change to this rule is already waiting for approval');
  if (latest.revision !== input.expectedRevision) throw new HttpError(409, 'STALE_VERSION', 'The rule changed; reload and retry');

  const timing = (
    await tx.query<{ future: boolean; after_latest: boolean }>(
      `select $1::timestamptz > now() as future, $1::timestamptz > $2::timestamptz as after_latest`,
      [input.effectiveFrom, latest.effective_from],
    )
  ).rows[0]!;
  if (!timing.future) throw new HttpError(422, 'EFFECTIVE_DATE_NOT_FUTURE', 'A rule change takes effect from a future date only');
  if (!timing.after_latest) throw new HttpError(422, 'EFFECTIVE_DATE_BEFORE_LATEST', 'A rule change must take effect after the latest revision of the rule');

  const active = input.active ?? latest.active;
  // DF12 keeps mandatory notices in-app; an EMAIL rule (0247) is an extra channel the company chose, and may be switched off again
  // through the same independent approval, leaving the in-app notice as it was.
  if (!active && !latest.optional_event && latest.channel === 'IN_APP') throw new HttpError(422, 'MANDATORY_RULE', 'A mandatory notification rule cannot be switched off');
  const reminderTiming = nextTiming(latest, input);
  const retiming = timingChanged(latest, reminderTiming);

  const template = (
    await tx.query<{ language: string; subject_template: string | null; body_template: string; approved_placeholders: string[] }>(
      `select language, subject_template, body_template, approved_placeholders from notification_template where company_id = $1 and id = $2`,
      [grant.companyId, latest.template_id],
    )
  ).rows[0]!;
  const rewording = input.subjectTemplate !== undefined || input.bodyTemplate !== undefined;
  const subject = input.subjectTemplate !== undefined ? input.subjectTemplate : template.subject_template;
  const body = input.bodyTemplate ?? template.body_template;
  if (rewording && subject === template.subject_template && body === template.body_template) {
    throw new HttpError(422, 'NO_CHANGE', 'The wording is unchanged');
  }
  if (!rewording && active === latest.active && !retiming) throw new HttpError(422, 'NO_CHANGE', 'The revision changes nothing');
  if (body.trim() === '') throw new HttpError(422, 'VALIDATION_FAILED', 'The message body cannot be blank');
  for (const text of [subject ?? '', body]) {
    const bad = latest.channel === 'EMAIL' ? unapprovedEmailPlaceholder(text, template.approved_placeholders) : unapprovedPlaceholder(text, template.approved_placeholders);
    if (bad) throw new HttpError(422, 'PLACEHOLDER_NOT_APPROVED', 'The wording uses a placeholder that is not approved for this message', { placeholder: bad });
  }
  if (latest.channel === 'EMAIL') refuseEmailWording(subject, body);

  let templateId = latest.template_id;
  let templateRevision = latest.template_revision;
  if (rewording) {
    const created = (
      await tx.query<{ id: string; revision: number }>(
        `insert into notification_template (company_id, code, revision, language, channel, subject_template, body_template, approved_placeholders, active, created_by, updated_by)
         select $1, $2, coalesce(max(revision), 0) + 1, $3, $4, $5, $6, $7, true, $8, $8
           from notification_template where company_id = $1 and code = $2
         returning id, revision`,
        [grant.companyId, latest.template_code, template.language, latest.channel, subject, body, template.approved_placeholders, grant.userId],
      )
    ).rows[0]!;
    templateId = created.id;
    templateRevision = created.revision;
    await writeAudit(tx, {
      companyId: grant.companyId,
      resource: 'notification_template',
      recordKey: created.id,
      actorUserId: grant.userId,
      actingAssignmentId: grant.assignmentId,
      action: 'CREATE',
      newVersion: 1,
      after: { operational: { code: latest.template_code, revision: created.revision, subjectChanged: subject !== template.subject_template, bodyChanged: body !== template.body_template } },
      reason: input.reason,
    });
  }

  // Numbered after every revision the rule has had, a rejected one included: its number stays its own.
  const rule = (
    await tx.query<{ id: string; revision: number; effective_from: Date }>(
      `insert into notification_rule (company_id, code, revision, event_type, channel, recipient_selector, template_code, template_revision, template_id,
                                      lead_minutes, retry_ceiling, optional_event, effective_from, active, publication_state, proposal_reason,
                                      wait_business_days, lead_days, overdue_every_days, created_by, updated_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::timestamptz, $14, 'PROPOSED', $16, $17, $18::smallint[], $19, $15, $15)
       returning id, revision, effective_from`,
      [
        grant.companyId,
        code,
        revisions[0]!.revision + 1,
        latest.event_type,
        latest.channel,
        latest.recipient_selector,
        latest.template_code,
        templateRevision,
        templateId,
        latest.lead_minutes,
        latest.retry_ceiling,
        latest.optional_event,
        input.effectiveFrom,
        active,
        grant.userId,
        input.reason.trim(),
        reminderTiming.wait_business_days,
        reminderTiming.lead_days,
        reminderTiming.overdue_every_days,
      ],
    )
  ).rows[0]!;
  await writeAudit(tx, {
    companyId: grant.companyId,
    resource: 'notification_rule',
    recordKey: rule.id,
    actorUserId: grant.userId,
    actingAssignmentId: grant.assignmentId,
    action: 'REVISE',
    newVersion: 1,
    before: { operational: { code, revision: latest.revision, active: latest.active, templateRevision: latest.template_revision, ...timingOf(latest) } },
    after: { operational: { code, revision: rule.revision, active, templateRevision, effectiveFrom: rule.effective_from.toISOString(), ...timingOf(reminderTiming) } },
    reason: input.reason,
  });
  return { id: rule.id, code, revision: rule.revision, templateRevision, active, ...timingOf(reminderTiming), effectiveFrom: rule.effective_from.toISOString(), status: 'PROPOSED' as const };
}

export interface EmailRuleInput {
  effectiveFrom: string;
  subjectTemplate?: string | undefined;
  bodyTemplate?: string | undefined;
  reason: string;
}

/** The email rule of an in-app rule is its own rule, under this code (I-35: a revision never changes a rule's channel). */
export const emailRuleCode = (code: string): string => `${code}_EMAIL`;

/**
 * FR-085 "configurable supported channels"; DF12 "Email may be enabled for non-confidential event templates": proposes email for one
 * event, as a new EMAIL rule beside the event's in-app rule, with the same event, recipients, timing, retry ceiling and optional flag
 * and its own template. Like any rule change (0133) it starts PROPOSED and comes into force only once someone else publishes it,
 * before its date. The template keeps only the in-app template's state placeholders; without wording of its own, it takes the in-app
 * subject when that subject is email-safe, else a neutral one. Later changes are revisions of the email rule (reviseRule).
 */
export async function proposeEmailRule(tx: Queryable, grant: AccessGrant, code: string, input: EmailRuleInput) {
  const emailCode = emailRuleCode(code);
  if (!/^[A-Z][A-Z0-9_]{0,59}$/.test(emailCode)) throw new HttpError(422, 'CODE_TOO_LONG', 'This rule code is too long to take an email rule');
  const source = (
    await tx.query<{
      event_type: string;
      channel: string;
      recipient_selector: string;
      template_id: string;
      lead_minutes: number;
      retry_ceiling: number;
      optional_event: boolean;
    }>(
      `select event_type, channel, recipient_selector, template_id, lead_minutes, retry_ceiling, optional_event
         from notification_rule where company_id = $1 and code = $2 and publication_state = 'PUBLISHED' order by revision desc limit 1`,
      [grant.companyId, code],
    )
  ).rows[0];
  // Every revision of the email rule, locked as a change locks them, so two proposals cannot both be first.
  const existing = (
    await tx.query<{ revision: number; publication_state: string }>(`select revision, publication_state from notification_rule where company_id = $1 and code = $2 order by revision desc for update`, [
      grant.companyId,
      emailCode,
    ])
  ).rows;
  await reassertAccess(tx, grant, 'notification', 'manage_rules', ['operational']);
  if (!source) throw notFound();
  if (source.channel !== 'IN_APP') throw new HttpError(422, 'NOT_AN_IN_APP_RULE', 'Email is proposed from an in-app rule');
  if (existing.some((r) => r.publication_state !== 'REJECTED')) {
    throw new HttpError(409, 'EMAIL_RULE_EXISTS', 'This event already has an email rule; change it with a revision', { code: emailCode });
  }
  const future = (await tx.query<{ future: boolean }>(`select $1::timestamptz > now() as future`, [input.effectiveFrom])).rows[0]!.future;
  if (!future) throw new HttpError(422, 'EFFECTIVE_DATE_NOT_FUTURE', 'A rule change takes effect from a future date only');

  const inApp = (
    await tx.query<{ language: string; subject_template: string | null; approved_placeholders: string[] }>(
      `select language, subject_template, approved_placeholders from notification_template where company_id = $1 and id = $2`,
      [grant.companyId, source.template_id],
    )
  ).rows[0]!;
  const approved = emailPlaceholdersOf(inApp.approved_placeholders);
  const derived =
    inApp.subject_template && !unapprovedEmailPlaceholder(inApp.subject_template, approved) && !emailContentRefusal(inApp.subject_template) ? inApp.subject_template : null;
  const subject = input.subjectTemplate ?? derived ?? DEFAULT_EMAIL_SUBJECT;
  const body = input.bodyTemplate ?? (derived ? `There is a new notice for you in HRMS: ${derived}.` : DEFAULT_EMAIL_BODY);
  if (subject.trim() === '' || body.trim() === '') throw new HttpError(422, 'VALIDATION_FAILED', 'The subject and body cannot be blank');
  for (const text of [subject, body]) {
    const bad = unapprovedEmailPlaceholder(text, approved);
    if (bad) throw new HttpError(422, 'PLACEHOLDER_NOT_APPROVED', 'The wording uses a placeholder that is not approved for email', { placeholder: bad, approved });
  }
  refuseEmailWording(subject, body);

  const template = (
    await tx.query<{ id: string; revision: number }>(
      `insert into notification_template (company_id, code, revision, language, channel, subject_template, body_template, approved_placeholders, active, created_by, updated_by)
       select $1, $2, coalesce(max(revision), 0) + 1, $3, 'EMAIL', $4, $5, $6, true, $7, $7
         from notification_template where company_id = $1 and code = $2
       returning id, revision`,
      [grant.companyId, emailCode, inApp.language, subject, body, approved, grant.userId],
    )
  ).rows[0]!;
  await writeAudit(tx, {
    companyId: grant.companyId,
    resource: 'notification_template',
    recordKey: template.id,
    actorUserId: grant.userId,
    actingAssignmentId: grant.assignmentId,
    action: 'CREATE',
    newVersion: 1,
    after: { operational: { code: emailCode, revision: template.revision, channel: 'EMAIL' } },
    reason: input.reason,
  });
  const rule = (
    await tx.query<{ id: string; revision: number; effective_from: Date }>(
      `insert into notification_rule (company_id, code, revision, event_type, channel, recipient_selector, template_code, template_revision, template_id,
                                      lead_minutes, retry_ceiling, optional_event, effective_from, active, publication_state, proposal_reason, created_by, updated_by)
       values ($1, $2, $3, $4, 'EMAIL', $5, $2, $6, $7, $8, $9, $10, $11::timestamptz, true, 'PROPOSED', $12, $13, $13)
       returning id, revision, effective_from`,
      [
        grant.companyId,
        emailCode,
        (existing[0]?.revision ?? 0) + 1,
        source.event_type,
        source.recipient_selector,
        template.revision,
        template.id,
        source.lead_minutes,
        source.retry_ceiling,
        source.optional_event,
        input.effectiveFrom,
        input.reason.trim(),
        grant.userId,
      ],
    )
  ).rows[0]!;
  await writeAudit(tx, {
    companyId: grant.companyId,
    resource: 'notification_rule',
    recordKey: rule.id,
    actorUserId: grant.userId,
    actingAssignmentId: grant.assignmentId,
    action: 'CREATE',
    newVersion: 1,
    after: { operational: { code: emailCode, revision: rule.revision, channel: 'EMAIL', eventType: source.event_type, from: code, effectiveFrom: rule.effective_from.toISOString() } },
    reason: input.reason,
  });
  return { id: rule.id, code: emailCode, revision: rule.revision, channel: 'EMAIL' as const, templateRevision: template.revision, effectiveFrom: rule.effective_from.toISOString(), status: 'PROPOSED' as const };
}

/** The changes waiting for a decision, each beside what is in force, for whoever holds the approval. */
export async function listRuleProposals(db: Queryable, grant: AccessGrant) {
  const rows = await db.query(
    `select r.id, r.code, r.revision, r.version, r.event_type as "eventType", r.optional_event as "optionalEvent", r.active, r.effective_from as "effectiveFrom",
            r.proposal_reason as "proposalReason", r.created_by as "proposedBy", u.account_key as "proposedByAccountKey",
            t.subject_template as "subjectTemplate", t.body_template as "bodyTemplate",
            r.wait_business_days as "waitBusinessDays", r.lead_days as "leadDays", r.overdue_every_days as "overdueEveryDays",
            cur.active as "currentActive", cur.subject_template as "currentSubjectTemplate", cur.body_template as "currentBodyTemplate",
            cur.wait_business_days as "currentWaitBusinessDays", cur.lead_days as "currentLeadDays", cur.overdue_every_days as "currentOverdueEveryDays"
       from notification_rule r
       join notification_template t on t.company_id = r.company_id and t.id = r.template_id
       left join user_account u on u.id = r.created_by
       left join lateral (select p.active, pt.subject_template, pt.body_template, p.wait_business_days, p.lead_days, p.overdue_every_days
                            from notification_rule p join notification_template pt on pt.company_id = p.company_id and pt.id = p.template_id
                           where p.company_id = r.company_id and p.code = r.code and p.publication_state = 'PUBLISHED'
                           order by p.revision desc limit 1) cur on true
      where r.company_id = $1 and r.publication_state = 'PROPOSED'
      order by r.effective_from, r.code`,
    [grant.companyId],
  );
  return { items: rows.rows };
}

interface ProposalRow {
  id: string;
  code: string;
  revision: number;
  version: number;
  created_by: string | null;
  effective_from: Date;
  publication_state: string;
}

/** Locks the rule's revisions as a change does, so a decision and a new change are ordered, and checks who decides. */
async function lockForDecision(tx: Queryable, grant: AccessGrant, id: string, expectedVersion: number): Promise<{ row: ProposalRow; published: ProposalRow | undefined }> {
  const code = (await tx.query<{ code: string }>(`select code from notification_rule where company_id = $1 and id = $2`, [grant.companyId, id])).rows[0]?.code;
  if (!code) throw notFound();
  const revisions = (
    await tx.query<ProposalRow>(
      `select id, code, revision, version, created_by, effective_from, publication_state from notification_rule where company_id = $1 and code = $2 order by revision desc for update`,
      [grant.companyId, code],
    )
  ).rows;
  const row = revisions.find((r) => r.id === id)!;
  if (row.version !== expectedVersion) throw new HttpError(409, 'STALE_VERSION', 'The rule changed; reload and retry');
  if (row.publication_state !== 'PROPOSED') throw new HttpError(409, 'INVALID_STATE', 'Only a proposed revision can be decided');
  if (row.created_by === grant.userId) throw new HttpError(403, 'SELF_APPROVAL', 'A rule change cannot be decided by its author');
  await reassertAccess(tx, grant, 'notification', 'approve_rules', ['operational']);
  const { departments, locations, employees } = grant.filters;
  if (grant.scopeKind !== 'COMPANY' || departments.length + locations.length + employees.length > 0) {
    throw new HttpError(403, 'SCOPE_EXCEEDS_ADMINISTRATOR', 'A notification rule applies to the whole company, which is wider than your administrative scope');
  }
  return { row, published: revisions.find((r) => r.publication_state === 'PUBLISHED') };
}

export async function publishRuleRevision(tx: Queryable, grant: AccessGrant, id: string, expectedVersion: number) {
  const { row, published } = await lockForDecision(tx, grant, id, expectedVersion);
  // FR-085 "takes effect only from its configured date"; I-35: never from the past. A date that went by unapproved needs a new proposal.
  const future = (await tx.query<{ future: boolean }>(`select $1::timestamptz > now() as future`, [row.effective_from])).rows[0]!.future;
  if (!future) throw new HttpError(422, 'EFFECTIVE_DATE_NOT_FUTURE', 'The date of this change has passed; reject it and propose a new date');
  // The superseded revision ends exactly when this one starts (an end already earlier is kept).
  if (published) {
    await tx.query(
      `update notification_rule set effective_to = $3::timestamptz, updated_by = $4
        where company_id = $1 and id = $2 and (effective_to is null or effective_to > $3::timestamptz)`,
      [grant.companyId, published.id, row.effective_from, grant.userId],
    );
  }
  await tx.query(`update notification_rule set publication_state = 'PUBLISHED', decided_by = $3, decided_at = now(), updated_by = $3 where company_id = $1 and id = $2`, [grant.companyId, id, grant.userId]);
  await writeAudit(tx, {
    companyId: grant.companyId,
    resource: 'notification_rule',
    recordKey: id,
    actorUserId: grant.userId,
    actingAssignmentId: grant.assignmentId,
    action: 'PUBLISH',
    priorVersion: row.version,
    after: { operational: { code: row.code, revision: row.revision, effectiveFrom: row.effective_from.toISOString() } },
  });
  return { id, code: row.code, revision: row.revision, effectiveFrom: row.effective_from.toISOString(), status: 'SCHEDULED' as const };
}

export async function rejectRuleRevision(tx: Queryable, grant: AccessGrant, id: string, expectedVersion: number, reason: string) {
  const { row } = await lockForDecision(tx, grant, id, expectedVersion);
  await tx.query(`update notification_rule set publication_state = 'REJECTED', decided_by = $3, decided_at = now(), decision_reason = $4, updated_by = $3 where company_id = $1 and id = $2`, [
    grant.companyId,
    id,
    grant.userId,
    reason.trim(),
  ]);
  await writeAudit(tx, {
    companyId: grant.companyId,
    resource: 'notification_rule',
    recordKey: id,
    actorUserId: grant.userId,
    actingAssignmentId: grant.assignmentId,
    action: 'REJECT',
    priorVersion: row.version,
    after: { operational: { code: row.code, revision: row.revision } },
    reason,
  });
  return { id, code: row.code, revision: row.revision, status: 'REJECTED' as const };
}
