// Reminders and escalations (DF03: a reminder after a wait in business days and an escalation to the fallback list after a
// longer one, without changing approval state or granting authority; DF11 / BR-031: confirmation reminders on set days before
// the due date, on the due date and repeatedly when overdue, only for a live case of an employee still on probation; DF12:
// document expiry). When each occurs is the reminder timing of the rule revision in force (FR-085, FR-082, BR-031; docs/03 I-98;
// catalogue.ts ReminderTiming), read once per run: DF03's 2 and 5 business days and DF11's 30/7/1/0 days and weekly overdue are
// only its starting values. Each occurrence has its own event key, so reruns never duplicate, and a published timing change moves
// only the occurrences still to come, since one already sent keeps its key. An extension changes the due date and therefore the
// future keys, while past occurrences stay recorded.
//
// Business days (FR-061; DF03 "Business days follow the company calendar"; I-98): the working days of the location calendar of the
// request's employee, counted as leave and attendance count them (shift/calendar.ts: the location's weekly offs, Saturday and Sunday
// by default, and its active holidays). A request about no employee has no location, so it counts Monday to Friday (DF05).
// Each job walks its rows in chunks, in id order, one transaction per chunk: an event and its notices commit together, so a crash
// loses at most the chunk in progress, and a rerun walks again, skips every key already recorded and raises what is left.
import { positiveIntFromEnv } from '../../db/budget.js';
import type { Queryable } from '../../db/queryable.js';
import { type Database, withTransaction } from '../../db/transaction.js';
import { taskDelegationLive } from '../access/authorize.js';
import { workingDaySql } from '../shift/calendar.js';
import { usersCoveringEmployee } from '../workflow/engine.js';
import { REMINDER_TIMING_START } from './catalogue.js';
import { fanOut, RULE_IN_FORCE } from './dispatcher.js';

/** The BRD sets no lead time for document expiry, so the notice is raised on the expiry date itself. */
export const DOCUMENT_EXPIRY_LEAD_DAYS = 0;
/**
 * Operational catch-up, not a business rule: a document whose notice date fell on a day the job did not run (worker
 * outage, failed run) or that was uploaded after that day's run is still noticed by a later run within this many
 * days; each notice is raised once (occurrence key).
 */
export const DOCUMENT_EXPIRY_CATCH_UP_DAYS = 7;

/** Tasks, cases or documents per transaction; a starting value, to be measured (G4). */
export const reminderChunkSize = (): number => positiveIntFromEnv('REMINDER_CHUNK_SIZE') ?? 100;

export interface ChunkOptions {
  chunkSize?: number;
}

/**
 * Walks rows in id order, one transaction per chunk. `read` answers the next rows after `after`, at most `limit`; `apply` handles
 * them in the same transaction. `add` hears a chunk's result only once that chunk is committed.
 */
async function inChunks<R extends { id: string }, T>(
  db: Database,
  limit: number,
  read: (tx: Queryable, after: string | null, limit: number) => Promise<R[]>,
  apply: (tx: Queryable, rows: R[]) => Promise<T>,
  add: (result: T) => void,
): Promise<void> {
  let after: string | null = null;
  for (;;) {
    const position: string | null = after;
    const chunk: { rows: number; last: string | null; result: T } = await withTransaction(db, async (tx) => {
      const rows = await read(tx, position, limit);
      return { rows: rows.length, last: rows.at(-1)?.id ?? null, result: await apply(tx, rows) };
    });
    add(chunk.result);
    if (chunk.rows < limit) return;
    after = chunk.last;
  }
}

export interface ReminderOptions extends ChunkOptions {
  /**
   * The company business date the run counts to (YYYY-MM-DD), as runDocumentExpiry and runCelebrations take theirs; the scheduler
   * leaves it out, so a run counts to today. The timing is the one in force when the run starts, whatever the date.
   */
  day?: string;
}

/** The reminder timing in force (I-98): null, or no lead days, where the rule that carries it is not in force, so nothing is raised. */
interface TimingInForce {
  reminderAfterBusinessDays: number | null;
  escalateAfterBusinessDays: number | null;
  confirmationLeadDays: number[];
  overdueEveryDays: number | null;
}

/** Reads the timing from the revision in force of each rule named after a timed event (0320; catalogue.ts REMINDER_TIMING_START). */
async function timingInForce(db: Queryable, companyId: string): Promise<TimingInForce> {
  const rows = (
    await db.query<{ code: string; wait_business_days: number | null; lead_days: number[] | null; overdue_every_days: number | null }>(
      `select r.code, r.wait_business_days, r.lead_days, r.overdue_every_days from notification_rule r
        where r.company_id = $1 and r.code = r.event_type and r.code = any($2::text[]) and ${RULE_IN_FORCE}`,
      [companyId, Object.keys(REMINDER_TIMING_START)],
    )
  ).rows;
  const ruleInForce = (code: string) => rows.find((r) => r.code === code);
  return {
    reminderAfterBusinessDays: ruleInForce('APPROVAL_REMINDER')?.wait_business_days ?? null,
    escalateAfterBusinessDays: ruleInForce('APPROVAL_ESCALATION')?.wait_business_days ?? null,
    confirmationLeadDays: ruleInForce('CONFIRMATION_DUE')?.lead_days ?? [],
    overdueEveryDays: ruleInForce('CONFIRMATION_OVERDUE')?.overdue_every_days ?? null,
  };
}

export async function runReminders(db: Database, companyId: string, options: ReminderOptions = {}) {
  const limit = options.chunkSize ?? reminderChunkSize();
  const day = options.day ?? null;
  const timing = await timingInForce(db, companyId);
  let created = 0;
  const count = (chunk: number) => {
    created += chunk;
  };
  await inChunks(
    db,
    limit,
    async (tx, after, size) =>
      (
        await tx.query<{ id: string; assignee_user_id: string; transaction_id: string; kind: string; owner_employee_id: string | null; assignee_can_act: boolean; business_days: number }>(
          `with d as (select coalesce($4::date, hrms_business_date($1, now())) as today)
           select t.id, t.assignee_user_id, bt.id as transaction_id, bt.kind, bt.owner_employee_id, ${taskDelegationLive('t')} as assignee_can_act,
                  (select count(*)::int from generate_series(hrms_business_date($1, t.created_at) + 1, d.today, interval '1 day') g(day)
                    where ${workingDaySql('g.day', 'bt.owner_employee_id', '$1')}) as business_days
             from d, approval_task t
             join approval_instance i on i.company_id = t.company_id and i.id = t.instance_id and i.state = 'ACTIVE'
             join business_transaction bt on bt.company_id = i.company_id and bt.id = i.transaction_id
             left join employee owner on owner.company_id = bt.company_id and owner.id = bt.owner_employee_id
             left join reference_value owner_status on owner_status.company_id = owner.company_id and owner_status.id = owner.status_id
            where t.company_id = $1 and t.state = 'PENDING'
              -- A confirmation review waits on a decision only while the employee is on probation (it would be refused).
              and (bt.kind <> 'employee_confirmation' or owner_status.code = 'ACTIVE_PROBATION')
              and ($2::uuid is null or t.id > $2)
            order by t.id limit $3`,
          [companyId, after, size, day],
        )
      ).rows,
    async (tx, tasks) => {
      let raised = 0;
      for (const t of tasks) {
        const base = { subjectEmployeeId: t.owner_employee_id, transactionId: t.transaction_id, transactionRevision: null, taskId: t.id, beneficiaryUserId: null };
        const data = { requestKind: t.kind.replace(/_/g, ' '), waitingDays: String(t.business_days) };
        const remindNow = timing.reminderAfterBusinessDays !== null && t.business_days >= timing.reminderAfterBusinessDays;
        const escalateNow = timing.escalateAfterBusinessDays !== null && t.business_days >= timing.escalateAfterBusinessDays;
        // An assignee whose scope no longer covers the employee, or whose delegation ended, cannot act on the task: no
        // reminder, only the escalation below, which tells the fallback list to review its routing (C4 "Changed organisation or manager").
        if (remindNow && t.assignee_can_act && (!t.owner_employee_id || (await usersCoveringEmployee(tx, companyId, [t.assignee_user_id], t.owner_employee_id)).length > 0)) {
          raised += (await fanOut(tx, companyId, `APPROVAL_REMINDER:${t.id}`, day, { ...base, eventType: 'APPROVAL_REMINDER', data })).created;
        }
        if (escalateNow) {
          raised += (await fanOut(tx, companyId, `APPROVAL_ESCALATION:${t.id}`, day, { ...base, eventType: 'APPROVAL_ESCALATION', data })).created;
        }
      }
      return raised;
    },
    count,
  );

  await inChunks(
    db,
    limit,
    async (tx, after, size) =>
      (
        await tx.query<{ id: string; employee_id: string; name: string; due: string; days_left: number }>(
          `select c.id, c.employee_id, e.display_name as name, to_char(c.current_due_date, 'YYYY-MM-DD') as due,
                  (c.current_due_date - coalesce($4::date, hrms_business_date($1, now())))::int as days_left
             from employee_confirmation c join employee e on e.company_id = c.company_id and e.id = c.employee_id
             join reference_value st on st.company_id = e.company_id and st.id = e.status_id
            where c.company_id = $1 and c.state in ('OPEN', 'REVIEW_PENDING') and st.code = 'ACTIVE_PROBATION'
              and ($2::uuid is null or c.id > $2)
            order by c.id limit $3`,
          [companyId, after, size, day],
        )
      ).rows,
    async (tx, cases) => {
      let raised = 0;
      for (const c of cases) {
        const leadDay = timing.confirmationLeadDays.includes(c.days_left);
        const overdue = c.days_left < 0 && timing.overdueEveryDays !== null && -c.days_left % timing.overdueEveryDays === 0;
        if (!leadDay && !overdue) continue;
        const key = overdue ? `CONFIRMATION_OVERDUE:${c.id}:${c.due}:${-c.days_left}` : `CONFIRMATION_DUE:${c.id}:${c.due}:${c.days_left}`;
        raised += (
          await fanOut(tx, companyId, key, day, {
            eventType: overdue ? 'CONFIRMATION_OVERDUE' : 'CONFIRMATION_DUE',
            fallbackKind: 'employee_confirmation',
            subjectEmployeeId: c.employee_id,
            transactionId: null,
            transactionRevision: null,
            taskId: null,
            beneficiaryUserId: null,
            data: { employeeName: c.name, dueDate: c.due, days: String(Math.abs(c.days_left)) },
          })
        ).created;
      }
      return raised;
    },
    count,
  );
  return { reminders: created };
}

/**
 * DF12 document expiry for a company business date: one DOCUMENT_EXPIRING event per document whose expiry date
 * is `leadDays` after `day` (by default the expiry date itself), keyed by document, expiry date and lead, so
 * reruns raise nothing new and a changed expiry date is a new occurrence. Recipients are the users who can read
 * that employee's documents (DOCUMENT_READERS, rechecked at delivery). The notice names the employee and the
 * date only; the document type, file name and content are never part of it.
 */
export async function runDocumentExpiry(db: Database, companyId: string, day: string, leadDays: number = DOCUMENT_EXPIRY_LEAD_DAYS, options: ChunkOptions = {}) {
  if (!Number.isInteger(leadDays) || leadDays < 0) throw new Error('leadDays must be a non-negative whole number of days');
  let events = 0;
  let notifications = 0;
  await inChunks(
    db,
    options.chunkSize ?? reminderChunkSize(),
    async (tx, after, size) =>
      (
        await tx.query<{ id: string; employee_id: string; name: string; code: string; expires_on: string }>(
          `select d.id, d.employee_id, e.display_name as name, e.employee_code as code, to_char(d.expires_on, 'YYYY-MM-DD') as expires_on
             from employee_document d join employee e on e.company_id = d.company_id and e.id = d.employee_id
            where d.company_id = $1 and d.expires_on between $2::date + $3::int - $4::int and $2::date + $3::int
              and ($5::uuid is null or d.id > $5)
            order by d.id limit $6`,
          [companyId, day, leadDays, DOCUMENT_EXPIRY_CATCH_UP_DAYS, after, size],
        )
      ).rows,
    async (tx, due) => {
      const tally = { events: 0, notifications: 0 };
      for (const d of due) {
        const result = await fanOut(tx, companyId, `DOCUMENT_EXPIRING:${d.id}:${d.expires_on}:${leadDays}`, day, {
          eventType: 'DOCUMENT_EXPIRING',
          subjectEmployeeId: d.employee_id,
          transactionId: null,
          transactionRevision: null,
          taskId: null,
          beneficiaryUserId: null,
          data: { employeeName: d.name, employeeCode: d.code, expiresOn: d.expires_on },
        });
        if (result.recorded) tally.events++;
        tally.notifications += result.created;
      }
      return tally;
    },
    (tally) => {
      events += tally.events;
      notifications += tally.notifications;
    },
  );
  return { day, events, notifications };
}
