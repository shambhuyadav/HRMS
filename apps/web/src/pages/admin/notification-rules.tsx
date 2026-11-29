// The notification rules screen (FR-085, FR-061; DF12): every revision of every rule, a new revision, and email rules.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { ButtonRow, CheckField, FormField, FormGrid } from '@/components/form-field';
import { Hint, HintLine } from '@/components/hint';
import { LoadingLine } from '@/components/loading-line';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { api, ApiError, formatDate } from '../../api';
import { useSession } from '../../session';
import { Badge, Empty, ErrorNote, Notice, Section } from '../../ui';

// ---------------------------------------------------------------------------------------------------------
// Notification rules (FR-085, FR-061; DF12; decision I-35): every revision of every rule with its wording. A change is
// a new revision effective from a future instant later than the latest one, audited with its reason; the revision it
// supersedes ends exactly then, so one revision is ever in force. Only the wording (approved placeholders only), the
// reminder timing of the rule that carries it (FR-085, FR-082, BR-031; decision I-98) and, for an optional rule, whether
// it sends can change: event, channel, recipients and retry ceiling carry over, and a mandatory rule cannot be switched
// off. The server decides every rule; this screen only shows what it returned.
// ---------------------------------------------------------------------------------------------------------

/** GET /v1/notifications/rules and POST /v1/notifications/rules/:code/revisions (ceiling only, never a default duty). */
export const MANAGE_RULES = 'notification.manage_rules.operational';

/**
 * I-98: when a reminder occurs. Only the rule named after a reminder event carries one of these, and the server says which; the
 * other rules of that event follow it. Absent from a server that predates them.
 */
export interface RuleTiming {
  /** APPROVAL_REMINDER, APPROVAL_ESCALATION: business days a pending decision waits before the notice. */
  waitBusinessDays?: number | null;
  /** CONFIRMATION_DUE: days before the due date, largest first; 0 is the due date. */
  leadDays?: number[] | null;
  /** CONFIRMATION_OVERDUE: days between reminders while overdue. */
  overdueEveryDays?: number | null;
}

type TimingField = keyof RuleTiming;

/** The timing a revision carries, if any. */
function carriedTiming(r: RuleTiming): TimingField | null {
  if (r.waitBusinessDays != null) return 'waitBusinessDays';
  if (r.leadDays != null) return 'leadDays';
  if (r.overdueEveryDays != null) return 'overdueEveryDays';
  return null;
}

/** A revision's reminder timing in words, or null when it carries none. */
export function timingWords(r: RuleTiming): string | null {
  if (r.waitBusinessDays != null) return `after ${r.waitBusinessDays} business days waiting`;
  if (r.leadDays != null) return `${r.leadDays.join(', ')} days before the due date (0 is the due date)`;
  if (r.overdueEveryDays != null) return `every ${r.overdueEveryDays} days while overdue`;
  return null;
}

/** Days typed as "30, 7, 1, 0": each different day once, largest first, as the server keeps them; null when a part is not a whole number. */
function daysFrom(text: string): number[] | null {
  const parts = text.split(',').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0 || parts.some((p) => !/^\d+$/.test(p))) return null;
  return [...new Set(parts.map(Number))].sort((a, b) => b - a);
}

/** Two lists of days, each largest first, name the same days. */
const sameDays = (a: number[] | null | undefined, b: number[] | null | undefined) => (a ?? []).join(',') === (b ?? []).join(',');

/** The timing a revision carries as the form edits it: days as "30, 7, 1, 0", or one number of days. */
function timingTextOf(r: RuleTiming): string {
  if (r.leadDays != null) return r.leadDays.join(', ');
  if (r.waitBusinessDays != null) return String(r.waitBusinessDays);
  if (r.overdueEveryDays != null) return String(r.overdueEveryDays);
  return '';
}

/** What the typed timing would send for the rule's own timing, or null while it is not whole numbers of days. */
function typedTiming(field: TimingField, text: string): RuleTiming | null {
  if (field === 'leadDays') {
    const days = daysFrom(text);
    return days ? { leadDays: days } : null;
  }
  const value = text.trim();
  if (!/^\d+$/.test(value)) return null;
  if (field === 'waitBusinessDays') return { waitBusinessDays: Number(value) };
  return { overdueEveryDays: Number(value) };
}

/** Whether the typed timing differs from what the revision carries. */
function timingDiffers(typed: RuleTiming, latest: RuleTiming): boolean {
  if (typed.leadDays !== undefined) return !sameDays(typed.leadDays, latest.leadDays);
  if (typed.waitBusinessDays !== undefined) return typed.waitBusinessDays !== latest.waitBusinessDays;
  return typed.overdueEveryDays !== latest.overdueEveryDays;
}

/** The label of the timing field, by the timing the rule carries. */
const TIMING_LABEL: Readonly<Record<TimingField, string>> = {
  waitBusinessDays: 'Business days a decision waits before this notice',
  leadDays: 'Days before the due date (comma-separated; 0 is the due date)',
  overdueEveryDays: 'Days between reminders while overdue',
};

interface RuleRevision extends RuleTiming {
  id: string;
  code: string;
  revision: number;
  eventType: string;
  channel: string;
  recipientSelector: string;
  optionalEvent: boolean;
  active: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
  retryCeiling: number;
  templateCode: string;
  templateRevision: number;
  subjectTemplate: string | null;
  bodyTemplate: string;
  approvedPlaceholders: string[];
  proposalReason?: string | null;
  decisionReason?: string | null;
  /** Worked out by the server: PROPOSED or REJECTED until published; then from its clock, IN_FORCE, SCHEDULED or SUPERSEDED. */
  status: string;
}

const RULE_STATUS: Record<string, { label: string; tone: 'good' | 'warn' | 'bad' | 'neutral' }> = {
  IN_FORCE: { label: 'in force', tone: 'good' },
  SCHEDULED: { label: 'scheduled', tone: 'warn' },
  SUPERSEDED: { label: 'superseded', tone: 'neutral' },
  PROPOSED: { label: 'waiting for approval', tone: 'warn' },
  REJECTED: { label: 'rejected', tone: 'bad' },
};

const pad2 = (n: number) => String(n).padStart(2, '0');

/** An instant shown as the viewer's local date and time. */
export function localDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatDate(iso);
  return `${formatDate(iso)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const readableCode = (code: string) => code.replace(/_/g, ' ').toLowerCase();

/** The API's refusals of a rule revision (modules/notification/rules.ts) in plain words; null for anything else. */
function revisionRefusal(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  switch (error.code) {
    case 'EFFECTIVE_DATE_NOT_FUTURE':
      return 'A change takes effect from a future date and time only. Choose a later moment.';
    case 'EFFECTIVE_DATE_BEFORE_LATEST':
      return 'A change must take effect after the latest revision of this rule starts. Choose a later moment.';
    case 'MANDATORY_RULE':
      return 'This notification is mandatory and cannot be switched off.';
    case 'NO_CHANGE':
      return 'This revision changes nothing: the wording, the reminder timing and whether the notification is sent are as they are now.';
    case 'TIMING_OUT_OF_RANGE': {
      // The server names the bound it applied (rules.ts TIMING_LIMITS); this screen holds none of its own.
      const limit = (error.details ?? {}) as { field?: string; min?: number; max?: number };
      const range = `from ${limit.min ?? '—'} to ${limit.max ?? '—'}`;
      if (limit.field === 'leadDayCount') return `Name ${range} different days before the due date.`;
      if (limit.field === 'leadDays') return `Each day before the due date must be a whole number ${range}.`;
      return `The reminder timing must be a whole number of days ${range}.`;
    }
    case 'TIMING_NOT_APPLICABLE':
      return 'This notification has no reminder timing of its own; it follows the rule named after its event.';
    case 'REVISION_PENDING':
      return 'A change to this rule is already waiting for approval. It has to be decided before another can be proposed.';
    case 'PLACEHOLDER_NOT_APPROVED': {
      const placeholder = (error.details as { placeholder?: string } | undefined)?.placeholder;
      return `The wording uses ${placeholder ? `{{${placeholder}}}` : 'a placeholder'}, which is not approved for this message. Use only the approved placeholders.`;
    }
    case 'VALIDATION_FAILED':
      return 'The message cannot be blank.';
    case 'STALE_VERSION':
      return 'This rule changed since the page loaded it, so nothing was saved. It has been reloaded: check it and schedule the change again.';
    case 'NOT_FOUND':
      return 'This rule is not available in the selected company.';
    case 'FORBIDDEN':
      return 'The selected role cannot change notification rules.';
    default:
      return null;
  }
}

export function NotificationRulesPage() {
  const { can, stored } = useSession();
  const qc = useQueryClient();
  const allowed = can(MANAGE_RULES);
  // The selected company and assignment are part of the key, so one role's answer is never shown under another.
  const key = ['notification-rules', `${stored?.companyId ?? '-'}:${stored?.assignmentId ?? '-'}`] as const;
  const rules = useQuery({ queryKey: key, enabled: allowed, queryFn: () => api<{ items: RuleRevision[] }>('/v1/notifications/rules') });
  const [editing, setEditing] = useState<string | null>(null);
  const [scheduled, setScheduled] = useState<string | null>(null);
  const groups = useMemo(() => {
    const byCode = new Map<string, RuleRevision[]>();
    for (const r of rules.data?.items ?? []) byCode.set(r.code, [...(byCode.get(r.code) ?? []), r]);
    return [...byCode.entries()].map(([code, revisions]) => ({ code, revisions: [...revisions].sort((a, b) => a.revision - b.revision) }));
  }, [rules.data]);
  // An in-app rule whose email rule (CODE_EMAIL) exists in any state, proposed or rejected included, is not offered email again.
  const codes = useMemo(() => new Set(groups.map((g) => g.code)), [groups]);

  if (!allowed) {
    return (
      <Section title="Notification rules">
        <Empty>The selected role cannot change notification rules; that needs the rule-management grant.</Empty>
      </Section>
    );
  }
  return (
    <Section title="Notification rules">
      <Hint>
        A change is a new revision that takes effect from a future date and time once someone other than its author approves it; the revision before it then ends at that moment, so
        one revision is in force at a time. Only the wording, the timing of a reminder and, for an optional notification, whether it is sent can change. The event, channel,
        recipients and retry ceiling carry over unchanged. A timing change moves only the reminders still to come; one already sent is never sent again.
      </Hint>
      <Notice notice={scheduled ? { text: scheduled, ok: true } : null} />
      {rules.isPending && <LoadingLine>Loading rules…</LoadingLine>}
      <ErrorNote error={rules.error} />
      {rules.data && groups.length === 0 && <Empty>No notification rules are configured.</Empty>}
      {/* `tasks`: the list's marker class, which styles.css draws each rule by, as in the decision lists. */}
      <ul className="tasks">
        {groups.map(({ code, revisions }) => {
          // A rejected revision was never in force: the next change builds on what came before it.
          const latest = [...revisions].reverse().find((r) => r.status !== 'REJECTED') ?? revisions[revisions.length - 1]!;
          const pending = latest.status === 'PROPOSED';
          const inForce = revisions.find((r) => r.status === 'IN_FORCE');
          const changing = editing === code;
          const proposingEmail = editing === `${code}:email`;
          // I-98: the rule's own reminder timing, or the rule named after its event whose timing it follows.
          const ownTiming = timingWords(latest);
          const timedBy = ownTiming ? undefined : groups.find((g) => g.code === latest.eventType && g.code !== code && g.revisions.some((r) => carriedTiming(r) !== null));
          const showsTiming = revisions.some((r) => carriedTiming(r) !== null);
          return (
            <li key={code} aria-label={`Rule ${code}`}>
              <div>
                <strong>{code}</strong> <Badge tone={latest.optionalEvent ? 'neutral' : 'warn'}>{latest.optionalEvent ? 'optional' : 'mandatory'}</Badge>{' '}
                {inForce && <Badge tone={inForce.active ? 'good' : 'neutral'}>{inForce.active ? 'sending now' : 'switched off now'}</Badge>}
              </div>
              <dl className="kv">
                <div>
                  <dt>Event</dt>
                  <dd>{readableCode(latest.eventType)}</dd>
                </div>
                <div>
                  <dt>Channel</dt>
                  <dd>{readableCode(latest.channel)}</dd>
                </div>
                <div>
                  <dt>Recipients</dt>
                  <dd>{readableCode(latest.recipientSelector)}</dd>
                </div>
                <div>
                  <dt>Retry ceiling</dt>
                  <dd>{latest.retryCeiling}</dd>
                </div>
                {ownTiming && (
                  <div>
                    <dt>Timing</dt>
                    <dd>{ownTiming}</dd>
                  </div>
                )}
                {timedBy && (
                  <div>
                    <dt>Timing</dt>
                    <dd>as set on {timedBy.code}</dd>
                  </div>
                )}
              </dl>
              <Table aria-label={`Revisions of ${code}`}>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Revision</TableHead>
                    <TableHead scope="col">Status</TableHead>
                    <TableHead scope="col">From</TableHead>
                    <TableHead scope="col">Until</TableHead>
                    <TableHead scope="col">Sent</TableHead>
                    {showsTiming && <TableHead scope="col">Timing</TableHead>}
                    <TableHead scope="col">Subject</TableHead>
                    <TableHead scope="col">Message</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {revisions.map((r) => {
                    const status = RULE_STATUS[r.status] ?? { label: readableCode(r.status), tone: 'neutral' as const };
                    return (
                      <TableRow key={r.id}>
                        <TableCell>
                          {r.revision} <Hint as="span">wording {r.templateRevision}</Hint>
                        </TableCell>
                        <TableCell>
                          <Badge tone={status.tone}>{status.label}</Badge>
                          {r.status === 'REJECTED' && r.decisionReason ? <HintLine>{r.decisionReason}</HintLine> : null}
                        </TableCell>
                        <TableCell>{localDateTime(r.effectiveFrom)}</TableCell>
                        <TableCell>{localDateTime(r.effectiveTo)}</TableCell>
                        <TableCell>{r.active ? 'yes' : 'no (switched off)'}</TableCell>
                        {showsTiming && <TableCell>{timingWords(r) ?? '—'}</TableCell>}
                        <TableCell>{r.subjectTemplate ?? '—'}</TableCell>
                        <TableCell>{r.bodyTemplate}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
              {changing && (
                <RuleRevisionForm
                  latest={latest}
                  onCancel={() => setEditing(null)}
                  onStale={() => void qc.invalidateQueries({ queryKey: key })}
                  onScheduled={(text) => {
                    setEditing(null);
                    setScheduled(text);
                    void qc.invalidateQueries({ queryKey: key });
                  }}
                />
              )}
              {proposingEmail && (
                <EmailRuleForm
                  source={latest}
                  onCancel={() => setEditing(null)}
                  onProposed={(text) => {
                    setEditing(null);
                    setScheduled(text);
                    void qc.invalidateQueries({ queryKey: key });
                  }}
                />
              )}
              {!changing && !proposingEmail && (
                <>
                  {pending ? (
                    <Hint>A change is waiting for approval; it has to be decided before another can be proposed.</Hint>
                  ) : (
                    <ButtonRow>
                      <Button
                        type="button"
                        variant="outline"
                        aria-label={`Change ${code}`}
                        onClick={() => {
                          setScheduled(null);
                          setEditing(code);
                        }}
                      >
                        Change
                      </Button>
                    </ButtonRow>
                  )}
                  {latest.channel === 'IN_APP' && !codes.has(`${code}_EMAIL`) && (
                    <ButtonRow>
                      <Button
                        type="button"
                        variant="outline"
                        aria-label={`Propose email for ${code}`}
                        onClick={() => {
                          setScheduled(null);
                          setEditing(`${code}:email`);
                        }}
                      >
                        Propose email
                      </Button>
                    </ButtonRow>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function RuleRevisionForm({ latest, onScheduled, onStale, onCancel }: { latest: RuleRevision; onScheduled: (text: string) => void; onStale: () => void; onCancel: () => void }) {
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [active, setActive] = useState(latest.active);
  const [subject, setSubject] = useState(latest.subjectTemplate ?? '');
  const [body, setBody] = useState(latest.bodyTemplate);
  const [reason, setReason] = useState('');
  // I-98: the one reminder timing this rule carries, edited as text; the server checks its bounds.
  const timingField = carriedTiming(latest);
  const [timingText, setTimingText] = useState(timingTextOf(latest));
  // The datetime-local value is the viewer's local time; the API takes the instant.
  const instant = effectiveFrom ? new Date(effectiveFrom) : null;
  const validInstant = instant !== null && !Number.isNaN(instant.getTime());
  const subjectValue = subject.trim() === '' ? null : subject;
  const subjectChanged = subjectValue !== latest.subjectTemplate;
  const bodyChanged = body !== latest.bodyTemplate;
  const activeChanged = active !== latest.active;
  const typed = timingField ? typedTiming(timingField, timingText) : null;
  const timingValid = timingField === null || typed !== null;
  const timingChanged = typed !== null && timingDiffers(typed, latest);
  const save = useMutation({
    mutationFn: () =>
      api<{ revision: number; effectiveFrom: string }>(`/v1/notifications/rules/${encodeURIComponent(latest.code)}/revisions`, {
        body: {
          expectedRevision: latest.revision,
          effectiveFrom: instant!.toISOString(),
          reason: reason.trim(),
          ...(activeChanged ? { active } : {}),
          ...(subjectChanged ? { subjectTemplate: subjectValue } : {}),
          ...(bodyChanged ? { bodyTemplate: body } : {}),
          ...(timingChanged ? typed : {}),
        },
      }),
    onSuccess: (r) => onScheduled(`Revision ${r.revision} of ${latest.code} is waiting for approval. Once approved it takes effect from ${localDateTime(r.effectiveFrom)}.`),
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'STALE_VERSION') onStale();
    },
  });
  const ready = validInstant && (subjectChanged || bodyChanged || activeChanged || timingChanged) && timingValid && body.trim() !== '' && reason.trim() !== '' && !save.isPending;
  const refusal = revisionRefusal(save.error);
  return (
    <FormGrid
      aria-label={`Change ${latest.code}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) save.mutate();
      }}
    >
      <FormField>
        Takes effect from
        <Input type="datetime-local" required value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} />
      </FormField>
      {latest.optionalEvent ? (
        <CheckField>
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Send this notification
        </CheckField>
      ) : (
        <Hint>Mandatory: this notification cannot be switched off.</Hint>
      )}
      <FormField className="col-span-full">
        Subject (optional)
        <Input maxLength={200} value={subject} onChange={(e) => setSubject(e.target.value)} />
      </FormField>
      <FormField className="col-span-full">
        Message
        <Textarea rows={3} maxLength={1000} value={body} onChange={(e) => setBody(e.target.value)} />
      </FormField>
      <Hint>
        {latest.approvedPlaceholders.length === 0
          ? 'This message has no approved placeholders.'
          : `Approved placeholders: ${latest.approvedPlaceholders.map((p) => `{{${p}}}`).join(', ')}.`}
      </Hint>
      {timingField && (
        <FormField className="col-span-full">
          {TIMING_LABEL[timingField]}
          <Input inputMode="numeric" value={timingText} onChange={(e) => setTimingText(e.target.value)} />
        </FormField>
      )}
      {timingField && !timingValid && <Hint>Enter whole numbers of days.</Hint>}
      <FormField className="col-span-full">
        Reason for the change
        <Input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </FormField>
      <ButtonRow className="col-span-full">
        <Button type="submit" disabled={!ready}>
          Propose change
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </ButtonRow>
      <SaveProblem error={save.error} refusal={refusal} />
    </FormGrid>
  );
}

/** Why a rule change was not saved: the refusal in plain words, or the API's answer when there are none for it. */
function SaveProblem({ error, refusal }: { error: unknown; refusal: string | null }) {
  if (!error) return null;
  if (refusal) return <Notice notice={{ text: refusal, ok: false }} />;
  return (
    <div className="col-span-full">
      <ErrorNote error={error} />
    </div>
  );
}

/** The API's refusals of an email proposal (rules.ts proposeEmailRule) in plain words; the revision refusals cover the rest. */
function emailRefusal(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  switch (error.code) {
    case 'EMAIL_RULE_EXISTS':
      return 'This notification already has an email rule. Change that rule instead.';
    case 'NOT_AN_IN_APP_RULE':
      return 'Email is proposed from an in-app notification only.';
    case 'CODE_TOO_LONG':
      return 'This notification’s code is too long to take an email rule.';
    default:
      return revisionRefusal(error);
  }
}

/**
 * FR-085 "configurable supported channels"; DF12: email for one event, proposed beside its in-app rule (POST
 * /v1/notifications/rules/:code/email). Like any rule change it waits for someone else to approve it, and nothing is sent until the
 * server also has email (SMTP) settings. Blank wording lets the server derive a safe subject and message from the in-app one.
 */
function EmailRuleForm({ source, onProposed, onCancel }: { source: RuleRevision; onProposed: (text: string) => void; onCancel: () => void }) {
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [reason, setReason] = useState('');
  const instant = effectiveFrom ? new Date(effectiveFrom) : null;
  const validInstant = instant !== null && !Number.isNaN(instant.getTime());
  const save = useMutation({
    mutationFn: () =>
      api<{ code: string; effectiveFrom: string }>(`/v1/notifications/rules/${encodeURIComponent(source.code)}/email`, {
        body: {
          effectiveFrom: instant!.toISOString(),
          reason: reason.trim(),
          ...(subject.trim() ? { subjectTemplate: subject.trim() } : {}),
          ...(body.trim() ? { bodyTemplate: body.trim() } : {}),
        },
      }),
    onSuccess: (r) => onProposed(`Email for ${source.code} is waiting for approval as ${r.code}. Once approved it applies from ${localDateTime(r.effectiveFrom)}; nothing is sent until email is set up on the server.`),
  });
  const ready = validInstant && reason.trim() !== '' && !save.isPending;
  const refusal = emailRefusal(save.error);
  return (
    <FormGrid
      aria-label={`Propose email for ${source.code}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) save.mutate();
      }}
    >
      <FormField>
        Takes effect from
        <Input type="datetime-local" required value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} />
      </FormField>
      <FormField className="col-span-full">
        Email subject (optional)
        <Input maxLength={150} value={subject} onChange={(e) => setSubject(e.target.value)} />
      </FormField>
      <FormField className="col-span-full">
        Email message (optional)
        <Textarea rows={3} maxLength={1000} value={body} onChange={(e) => setBody(e.target.value)} />
      </FormField>
      <Hint>
        Left blank, the email takes a safe subject and message from the in-app notification. Recipients, timing and retries are the in-app
        notification’s.{' '}
        {source.approvedPlaceholders.length > 0 && `Approved placeholders: ${source.approvedPlaceholders.map((p) => `{{${p}}}`).join(', ')}.`}
      </Hint>
      <FormField className="col-span-full">
        Reason
        <Input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </FormField>
      <ButtonRow className="col-span-full">
        <Button type="submit" disabled={!ready}>
          Propose email
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </ButtonRow>
      <SaveProblem error={save.error} refusal={refusal} />
    </FormGrid>
  );
}
