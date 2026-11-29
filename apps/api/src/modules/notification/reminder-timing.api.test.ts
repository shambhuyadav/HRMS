// When reminders occur (FR-085 "configurable ... reminder timing"; FR-082 "configurable reminders for confirmation review", "A
// fixture crossing the company business date moves from upcoming to due and then overdue"; BR-031 "Reminders follow configured lead
// time ... An extension updates future reminders and retains prior occurrences without sending duplicates"; FR-061; DF03; DF11;
// docs/03 I-98). The reminder job is run for a company business date, as the document-expiry and celebration jobs are, so one case or
// task is walked across dates with its own dates fixed; a fixture's due date is placed as closure.api.test.ts places it. Synthetic
// data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import { addDays, statusOf, today as businessDate } from '../lifecycle/lifecycle.fixtures.js';
import { runReminders } from './reminders.js';

let h: Harness;

/** A company with a manager, one HR reviewer on the confirmation and leave fallback lists, and active leave policies. */
interface World {
  company: Company;
  hr: TestActor;
  reviewer: TestActor;
  manager: TestActor;
  managerEmp: string;
  today: string;
}

async function world(): Promise<World> {
  const company = await h.makeCompany();
  const hr = await h.actor(company, 'HR_ADMINISTRATOR');
  const reviewer = await h.actor(company, 'HR_ADMINISTRATOR');
  await h.db.query(
    `insert into workflow_fallback_reviewer (company_id, kind, user_id, priority, active) values ($1, 'employee_confirmation', $2, 1, true), ($1, 'leave_request', $2, 1, true)`,
    [company.id, reviewer.user],
  );
  for (const p of (await h.call(hr, 'GET', '/v1/leave/policies')).json().items) await h.call(hr, 'POST', `/v1/leave/policies/${p.id}/activate`, { expectedVersion: p.version });
  const m = (await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(company))).json();
  await h.setStatus(company, m.id, 'ACTIVE_CONFIRMED');
  const manager = await h.actor(company, 'REPORTING_MANAGER', { employeeId: m.id });
  return { company, hr, reviewer, manager, managerEmp: m.id, today: await businessDate(h, company) };
}

/** A live review of a new probationer reporting to the manager, its due date placed on `dueDate`. */
async function confirmationCase(w: World, dueDate: string): Promise<{ caseId: string; employeeId: string }> {
  const e = (await h.call(w.hr, 'POST', '/v1/employees', h.newEmployeeBody(w.company))).json();
  await h.setStatus(w.company, e.id, 'ACTIVE_PROBATION');
  await h.call(w.hr, 'POST', `/v1/employees/${e.id}/manager`, { managerEmployeeId: w.managerEmp, effectiveFrom: e.joiningDate });
  const res = await h.call(w.hr, 'POST', '/v1/confirmations', { employeeId: e.id });
  expect(res.statusCode, res.body).toBe(201);
  const caseId = res.json().caseId as string;
  await placeDue(caseId, dueDate);
  return { caseId, employeeId: e.id as string };
}
const placeDue = (caseId: string, dueDate: string) => h.db.query(`update employee_confirmation set current_due_date = $2::date where id = $1`, [caseId, dueDate]);

/** The case's reminder events, as [event key, the business date it was raised for], oldest first. */
const occurrences = async (companyId: string, caseId: string) =>
  (
    await h.db.query<{ key: string; day: string }>(
      `select event_key as key, to_char(occurrence_date, 'YYYY-MM-DD') as day from notification_event
        where company_id = $1 and event_key like 'CONFIRMATION_%:' || $2 || ':%' order by occurrence_date, event_key`,
      [companyId, caseId],
    )
  ).rows.map((r) => [r.key, r.day]);

/** Every reminder of the case reached the manager and the HR reviewer, each once and delivered (BR-034). */
async function eachRecipientOnce(w: World, caseId: string) {
  const rows = (
    await h.db.query<{ key: string; recipient: string; n: number; delivered: number }>(
      `select e.event_key as key, n.recipient_user_id as recipient, count(*)::int as n, count(*) filter (where n.state = 'DELIVERED')::int as delivered
         from notification n join notification_event e on e.company_id = n.company_id and e.id = n.event_id
        where e.company_id = $1 and e.event_key like 'CONFIRMATION_%:' || $2 || ':%' group by 1, 2`,
      [w.company.id, caseId],
    )
  ).rows;
  for (const [key] of await occurrences(w.company.id, caseId)) {
    expect(
      rows.filter((r) => r.key === key).map((r) => [r.recipient, r.n, r.delivered]),
      key,
    ).toEqual(expect.arrayContaining([[w.manager.user, 1, 1], [w.reviewer.user, 1, 1]]));
    expect(rows.filter((r) => r.key === key)).toHaveLength(2);
  }
}

/** Runs the job on each business date from `from` to `to`, twice a day: the second run of a day raises nothing. */
async function walk(companyId: string, from: string, to: string) {
  for (let day = from; day <= to; day = addDays(day, 1)) {
    await runReminders(h.pool, companyId, { day });
    expect((await runReminders(h.pool, companyId, { day })).reminders, `second run on ${day}`).toBe(0);
  }
}

/** A Monday at least 30 days ahead, a working day for a one-day leave request. */
const leaveMonday = () => {
  const d = new Date(Date.now() + 30 * 86_400_000);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** One pending leave task, for a new employee of the manager at the company's HQ, waiting since the company-local date `createdOn`. */
async function leaveTask(w: World, createdOn: string): Promise<string> {
  const e = (await h.call(w.hr, 'POST', '/v1/employees', h.newEmployeeBody(w.company))).json();
  await h.setStatus(w.company, e.id, 'ACTIVE_CONFIRMED');
  const employee = await h.actor(w.company, 'EMPLOYEE', { employeeId: e.id });
  await h.call(w.hr, 'POST', `/v1/employees/${e.id}/manager`, { managerEmployeeId: w.managerEmp, effectiveFrom: '2026-01-05' });
  await h.call(w.hr, 'POST', '/v1/leave/adjustments', { employeeId: e.id, leaveType: 'CASUAL', kind: 'OPENING', units: '3', effectiveDate: '2026-01-05', reason: 'Opening (synthetic)', idempotencyKey: uniq('open-key-') });
  const submitted = await h.call(employee, 'POST', '/v1/leave/requests', { leaveType: 'CASUAL', startDate: leaveMonday(), endDate: leaveMonday() });
  expect(submitted.statusCode, submitted.body).toBe(201);
  const task = await h.one<{ id: string }>(
    `select t.id from approval_task t join approval_instance i on i.id = t.instance_id join leave_request lr on lr.transaction_id = i.transaction_id where lr.id = $1`,
    [submitted.json().requestId],
  );
  // The task's start moved to the date the test counts from, past the guards, as notification-chunks.api.test.ts moves it.
  await h.db.query('set session_replication_role = replica');
  try {
    await h.db.query(`update approval_task set created_at = ($2::date + time '10:00') at time zone 'Asia/Kolkata' where id = $1`, [task.id, createdOn]);
  } finally {
    await h.db.query('set session_replication_role = origin');
  }
  return task.id;
}

/** The task's reminder or escalation events, as the business date each was raised for. */
const taskEvents = async (companyId: string, eventType: 'APPROVAL_REMINDER' | 'APPROVAL_ESCALATION', taskId: string) =>
  (
    await h.db.query<{ day: string }>(`select to_char(occurrence_date, 'YYYY-MM-DD') as day from notification_event where company_id = $1 and event_key = $2`, [
      companyId,
      `${eventType}:${taskId}`,
    ])
  ).rows.map((r) => r.day);
const remindersTo = async (companyId: string, userId: string, taskId: string) =>
  (
    await h.db.query<{ body: string }>(
      `select n.body from notification n join notification_event e on e.company_id = n.company_id and e.id = n.event_id
        where e.company_id = $1 and e.event_key = $3 and n.recipient_user_id = $2 and n.state = 'DELIVERED'`,
      [companyId, userId, `APPROVAL_REMINDER:${taskId}`],
    )
  ).rows.map((r) => r.body);

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h?.stop();
});

describe('confirmation reminders as the business date passes (FR-082, BR-031, DF11)', () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
  });

  it('FR-082, BR-031: one case crosses the business date from upcoming to due to overdue; each reminder occurrence reaches each eligible recipient once', async () => {
    const due = addDays(w.today, 31);
    const { caseId, employeeId } = await confirmationCase(w, due);
    await walk(w.company.id, w.today, addDays(due, 14));

    // DF11's starting timing: 30, 7 and 1 days before, on the due date, then every 7 days overdue; nothing on any other day.
    expect(await occurrences(w.company.id, caseId)).toEqual([
      [`CONFIRMATION_DUE:${caseId}:${due}:30`, addDays(due, -30)],
      [`CONFIRMATION_DUE:${caseId}:${due}:7`, addDays(due, -7)],
      [`CONFIRMATION_DUE:${caseId}:${due}:1`, addDays(due, -1)],
      [`CONFIRMATION_DUE:${caseId}:${due}:0`, due],
      [`CONFIRMATION_OVERDUE:${caseId}:${due}:7`, addDays(due, 7)],
      [`CONFIRMATION_OVERDUE:${caseId}:${due}:14`, addDays(due, 14)],
    ]);
    await eachRecipientOnce(w, caseId);

    // The views follow the business date (the due date placed against today): upcoming, due, then overdue.
    const viewWith = async (daysLeft: number) => {
      await placeDue(caseId, addDays(w.today, daysLeft));
      return (await h.call(w.hr, 'GET', `/v1/confirmations/${caseId}`)).json().view as string;
    };
    expect([await viewWith(31), await viewWith(30), await viewWith(1), await viewWith(0), await viewWith(-1)]).toEqual(['LATER', 'UPCOMING', 'UPCOMING', 'DUE', 'OVERDUE']);
    // Nothing confirms or ends the probation by date.
    expect((await h.call(w.hr, 'GET', `/v1/confirmations/${caseId}`)).json()).toMatchObject({ state: 'OPEN', actualConfirmationDate: null });
    expect(await statusOf(h, employeeId)).toBe('ACTIVE_PROBATION');
  });

  it('BR-031: an extension moves the reminders still to come to the new due date, keeps the one already sent and sends none twice', async () => {
    const due = addDays(w.today, 7);
    const { caseId, employeeId } = await confirmationCase(w, due);
    await runReminders(h.pool, w.company.id, { day: w.today });
    expect(await occurrences(w.company.id, caseId)).toEqual([[`CONFIRMATION_DUE:${caseId}:${due}:7`, w.today]]);

    // DF11 extension through the API: the manager recommends one month, the HR reviewer decides.
    const version = (await h.call(w.hr, 'GET', `/v1/confirmations/${caseId}`)).json().version as number;
    const recommended = await h.call(w.manager, 'POST', `/v1/confirmations/${caseId}/recommendation`, {
      expectedVersion: version,
      recommendation: 'EXTEND',
      extensionMonths: 1,
      reason: 'Manager review (synthetic)',
    });
    expect(recommended.statusCode, recommended.body).toBe(200);
    const task = ((await h.call(w.reviewer, 'GET', '/v1/confirmations/tasks/mine')).json().items as { taskId: string; ownerEmployeeId: string }[]).find((t) => t.ownerEmployeeId === employeeId)!;
    const decided = await h.call(w.reviewer, 'POST', `/v1/confirmations/tasks/${task.taskId}/decision`, { decision: 'APPROVE', reason: 'HR decision (synthetic)', idempotencyKey: uniq('conf-key-') });
    expect(decided.statusCode, decided.body).toBe(200);
    const extended = (await h.call(w.hr, 'GET', `/v1/confirmations/${caseId}`)).json();
    expect(extended).toMatchObject({ state: 'OPEN', extensionCount: 1 });
    const newDue = extended.dueDate as string;
    expect(newDue > due).toBe(true);

    // The same day again: the earlier reminder stays as it was and nothing new is due.
    expect((await runReminders(h.pool, w.company.id, { day: w.today })).reminders).toBe(0);
    await walk(w.company.id, addDays(w.today, 1), newDue);
    expect(await occurrences(w.company.id, caseId)).toEqual([
      [`CONFIRMATION_DUE:${caseId}:${due}:7`, w.today],
      [`CONFIRMATION_DUE:${caseId}:${newDue}:30`, addDays(newDue, -30)],
      [`CONFIRMATION_DUE:${caseId}:${newDue}:7`, addDays(newDue, -7)],
      [`CONFIRMATION_DUE:${caseId}:${newDue}:1`, addDays(newDue, -1)],
      [`CONFIRMATION_DUE:${caseId}:${newDue}:0`, newDue],
    ]);
    await eachRecipientOnce(w, caseId);
    expect(await statusOf(h, employeeId)).toBe('ACTIVE_PROBATION');
  });
});

describe('business days on the company calendar (FR-061, DF03)', () => {
  let w: World;
  let north: string;
  beforeAll(async () => {
    w = await world();
    north = (await h.one<{ id: string }>(`insert into location (company_id, code, name, active) values ($1, 'NORTH', 'NORTH', true) returning id`, [w.company.id])).id;
  });
  const holiday = async (locationId: string, holidayDate: string) => {
    const res = await h.call(w.hr, 'POST', '/v1/holidays', { locationId, holidayDate, name: 'Synthetic holiday' });
    expect(res.statusCode, res.body).toBe(201);
  };

  it('FR-061: a holiday of the employee’s location inside the wait is not a business day, while a holiday of another location still is', async () => {
    // Another location's holiday on Tuesday 3 Nov 2026: the HQ request has waited Tuesday and Wednesday, two business days.
    await holiday(north, '2026-11-03');
    const elsewhere = await leaveTask(w, '2026-11-02');
    await runReminders(h.pool, w.company.id, { day: '2026-11-04' });
    expect(await taskEvents(w.company.id, 'APPROVAL_REMINDER', elsewhere)).toEqual(['2026-11-04']);

    // An HQ holiday on Tuesday 10 Nov 2026: by Wednesday the request has waited one business day, by Thursday two.
    await holiday(w.company.loc, '2026-11-10');
    const task = await leaveTask(w, '2026-11-09');
    await runReminders(h.pool, w.company.id, { day: '2026-11-11' });
    expect(await taskEvents(w.company.id, 'APPROVAL_REMINDER', task)).toEqual([]);
    await runReminders(h.pool, w.company.id, { day: '2026-11-12' });
    expect(await taskEvents(w.company.id, 'APPROVAL_REMINDER', task)).toEqual(['2026-11-12']);
    expect(await remindersTo(w.company.id, w.manager.user, task)).toEqual(['A leave request request has been waiting for your decision for 2 business days.']);

    // The escalation after 5 business days skips the holiday and the weekend: Wed 11, Thu 12, Fri 13, Mon 16, Tue 17.
    await runReminders(h.pool, w.company.id, { day: '2026-11-16' });
    expect(await taskEvents(w.company.id, 'APPROVAL_ESCALATION', task)).toEqual([]);
    await runReminders(h.pool, w.company.id, { day: '2026-11-17' });
    expect(await taskEvents(w.company.id, 'APPROVAL_ESCALATION', task)).toEqual(['2026-11-17']);
    // A rerun raises neither again.
    await runReminders(h.pool, w.company.id, { day: '2026-11-17' });
    expect(await taskEvents(w.company.id, 'APPROVAL_REMINDER', task)).toEqual(['2026-11-12']);
    expect(await taskEvents(w.company.id, 'APPROVAL_ESCALATION', task)).toEqual(['2026-11-17']);
  });
});

describe('a published rule change moves the reminders still to come (FR-085, FR-082, BR-031)', () => {
  let w: World;
  let author: TestActor;
  let approver: TestActor;
  const inFuture = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  /** I-35 and C6: proposed by one person, published by another, then its instant arrives (moved into the past, as rules.api.test.ts does). */
  const changeInForce = async (code: string, timing: Record<string, unknown>) => {
    const proposed = await h.call(author, 'POST', `/v1/notifications/rules/${code}/revisions`, { expectedRevision: 1, effectiveFrom: inFuture(60), reason: 'Reminder timing review (synthetic)', ...timing });
    expect(proposed.statusCode, proposed.body).toBe(201);
    const { id } = proposed.json() as { id: string };
    const version = (await h.one<{ version: number }>(`select version from notification_rule where id = $1`, [id])).version;
    const published = await h.call(approver, 'POST', `/v1/notifications/rules/proposals/${id}/publish`, { expectedVersion: version });
    expect(published.statusCode, published.body).toBe(200);
    return {
      proposed: proposed.json(),
      arrive: async () => {
        await h.db.query(`update notification_rule set effective_to = now() - interval '1 second' where company_id = $1 and code = $2 and revision = 1`, [w.company.id, code]);
        await h.db.query(`update notification_rule set effective_from = now() - interval '1 second' where company_id = $1 and code = $2 and revision = 2`, [w.company.id, code]);
      },
    };
  };

  beforeAll(async () => {
    w = await world();
    author = await h.actor(w.company, 'SYSTEM_ADMINISTRATOR', { extra: ['notification.manage_rules.operational'] });
    approver = await h.actor(w.company, 'HR_ADMINISTRATOR', { extra: ['notification.approve_rules.operational'] });
  });

  it('FR-085, FR-082, BR-031: new lead days move the next confirmation reminder; a reminder already sent is not sent again', async () => {
    const due = addDays(w.today, 40);
    const { caseId } = await confirmationCase(w, due);
    await runReminders(h.pool, w.company.id, { day: addDays(due, -30) });

    const change = await changeInForce('CONFIRMATION_DUE', { leadDays: [0, 3, 14, 30] });
    expect(change.proposed).toMatchObject({ leadDays: [30, 14, 3, 0], status: 'PROPOSED' });
    // Published but not yet in force: 14 days before is no reminder day.
    await runReminders(h.pool, w.company.id, { day: addDays(due, -14) });
    expect(await occurrences(w.company.id, caseId)).toEqual([[`CONFIRMATION_DUE:${caseId}:${due}:30`, addDays(due, -30)]]);

    await change.arrive();
    // The 30-day reminder is in the new timing too, and is not sent again.
    expect((await runReminders(h.pool, w.company.id, { day: addDays(due, -30) })).reminders).toBe(0);
    await walk(w.company.id, addDays(due, -14), due);
    expect(await occurrences(w.company.id, caseId)).toEqual([
      [`CONFIRMATION_DUE:${caseId}:${due}:30`, addDays(due, -30)],
      [`CONFIRMATION_DUE:${caseId}:${due}:14`, addDays(due, -14)],
      [`CONFIRMATION_DUE:${caseId}:${due}:3`, addDays(due, -3)],
      [`CONFIRMATION_DUE:${caseId}:${due}:0`, due],
    ]);
    // CONFIRMATION_DUE_HR follows the timing of CONFIRMATION_DUE: the HR reviewer heard of every occurrence, once.
    await eachRecipientOnce(w, caseId);
  });

  it('FR-085, FR-061: a longer approval reminder wait moves the next reminder; a task already reminded is not reminded again', async () => {
    // Monday 16 and Tuesday 17 Nov 2026; no holiday in this company.
    const first = await leaveTask(w, '2026-11-16');
    const second = await leaveTask(w, '2026-11-17');
    await runReminders(h.pool, w.company.id, { day: '2026-11-18' });
    expect([await taskEvents(w.company.id, 'APPROVAL_REMINDER', first), await taskEvents(w.company.id, 'APPROVAL_REMINDER', second)]).toEqual([['2026-11-18'], []]);

    const change = await changeInForce('APPROVAL_REMINDER', { waitBusinessDays: 3 });
    expect(change.proposed).toMatchObject({ waitBusinessDays: 3, status: 'PROPOSED' });
    await change.arrive();
    // Thursday: the second task has waited two business days, no longer enough; the first was reminded already.
    await runReminders(h.pool, w.company.id, { day: '2026-11-19' });
    expect(await taskEvents(w.company.id, 'APPROVAL_REMINDER', second)).toEqual([]);
    await runReminders(h.pool, w.company.id, { day: '2026-11-20' });
    expect([await taskEvents(w.company.id, 'APPROVAL_REMINDER', first), await taskEvents(w.company.id, 'APPROVAL_REMINDER', second)]).toEqual([['2026-11-18'], ['2026-11-20']]);
    expect(await remindersTo(w.company.id, w.manager.user, first)).toHaveLength(1);
    expect(await remindersTo(w.company.id, w.manager.user, second)).toEqual(['A leave request request has been waiting for your decision for 3 business days.']);

    // The escalation keeps its own timing, 5 business days: Monday 23 Nov for the first task, not yet for the second.
    await runReminders(h.pool, w.company.id, { day: '2026-11-23' });
    expect([await taskEvents(w.company.id, 'APPROVAL_ESCALATION', first), await taskEvents(w.company.id, 'APPROVAL_ESCALATION', second)]).toEqual([['2026-11-23'], []]);
  });
});
