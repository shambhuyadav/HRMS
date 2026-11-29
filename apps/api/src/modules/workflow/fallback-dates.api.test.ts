// Dated fallback reviewer entries (FR-003 "maintain manager and reviewer assignments with start/end dates", "Requests resolve to the
// valid manager for the configured routing date"; BR-005 "approved dated manager/reviewer relationships"; DF03; docs/03 I-98; 0321):
// routing takes only the entries valid on the routing date, the list keeps and shows each entry's period, and an upgrade makes every
// existing entry valid from the day it was created. The upgrade also gives existing timed notification rules the timing the code used
// (0320; FR-085, BR-031). Synthetic data only.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../../../../db/migrate.js';
import { CHECK_VIOLATION, expectSqlError, uniq } from '../../../../../db/tests/fixtures.js';
import { startEmptyTestDatabase, type TestDatabase } from '../../../../../db/tests/test-database.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import { addDays, today as businessDate } from '../lifecycle/lifecycle.fixtures.js';

let h: Harness;
let A: Company;
let hr: TestActor;
let first: TestActor;
let second: TestActor;
let today: string;

const KIND = 'profile_change';
type Entry = { userId: string; priority: number; effectiveFrom?: string; effectiveTo?: string | null };
const setList = (reviewers: Entry[]) => h.call(hr, 'PUT', `/v1/workflows/${KIND}/fallback-reviewers`, { reviewers });
const shown = async () =>
  ((await h.call(hr, 'GET', '/v1/workflows')).json().items as { kind: string; fallbackReviewers: Record<string, unknown>[] }[]).find((k) => k.kind === KIND)!.fallbackReviewers;

/** A new employee asks for a profile change; answers who the task went to, or the refusal. */
async function routedTo(): Promise<string> {
  const e = (await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A))).json();
  await h.setStatus(A, e.id, 'ACTIVE_CONFIRMED');
  const employee = await h.actor(A, 'EMPLOYEE', { employeeId: e.id });
  const res = await h.call(employee, 'POST', '/v1/me/profile-changes', { displayName: `Renamed ${uniq('S')} (synthetic)` });
  if (res.statusCode !== 201) return res.json().error as string;
  const task = await h.one<{ assignee: string }>(
    `select t.assignee_user_id as assignee from approval_task t join approval_instance i on i.company_id = t.company_id and i.id = t.instance_id
       join business_transaction bt on bt.company_id = i.company_id and bt.id = i.transaction_id
      where bt.company_id = $1 and bt.owner_employee_id = $2 and t.state = 'PENDING'`,
    [A.id, e.id],
  );
  return task.assignee;
}

beforeAll(async () => {
  h = await startHarness();
  A = await h.makeCompany();
  hr = await h.actor(A, 'HR_ADMINISTRATOR');
  first = await h.actor(A, 'HR_ADMINISTRATOR');
  second = await h.actor(A, 'HR_ADMINISTRATOR');
  today = await businessDate(h, A);
});

afterAll(async () => {
  await h?.stop();
});

describe('routing uses the fallback entries valid on the routing date (FR-003, BR-005)', () => {
  it('FR-003, BR-005: an ended or a future entry is passed over; the entry valid on the routing date is used', async () => {
    // Ended: on the list until yesterday.
    expect((await setList([{ userId: first.user, priority: 1, effectiveFrom: addDays(today, -30), effectiveTo: today }, { userId: second.user, priority: 2 }])).statusCode).toBe(200);
    expect(await routedTo()).toBe(second.user);
    // Not yet: on the list from tomorrow.
    expect((await setList([{ userId: first.user, priority: 1, effectiveFrom: addDays(today, 1), effectiveTo: null }, { userId: second.user, priority: 2 }])).statusCode).toBe(200);
    expect(await routedTo()).toBe(second.user);
    expect((await shown()).map((r) => [r.userId, r.effectiveFrom, r.effectiveTo, r.periodStatus])).toEqual([
      [first.user, addDays(today, 1), null, 'STARTS_LATER'],
      [second.user, today, null, 'IN_FORCE'],
    ]);
    // Valid on the routing date: the first in priority is used again.
    expect((await setList([{ userId: first.user, priority: 1, effectiveFrom: today }, { userId: second.user, priority: 2 }])).statusCode).toBe(200);
    expect(await routedTo()).toBe(first.user);
    // With no entry valid today, nobody is chosen: the repairable routing refusal, never an auto-approval (DF03).
    expect((await setList([{ userId: first.user, priority: 1, effectiveFrom: addDays(today, 7) }])).statusCode).toBe(200);
    expect(await routedTo()).toBe('NO_ELIGIBLE_REVIEWER');
  });

  it('FR-003: a listed entry keeps its period unless one is given, a new one starts today, a period must end after it starts and no end is set in the past; changes are audited', async () => {
    const start = addDays(today, -10);
    const end = addDays(today, 60);
    const saved = await setList([{ userId: first.user, priority: 1, effectiveFrom: start, effectiveTo: end }]);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().reviewers).toEqual([{ userId: first.user, priority: 1, effectiveFrom: start, effectiveTo: end }]);
    const kept = await setList([{ userId: first.user, priority: 1 }, { userId: second.user, priority: 2 }]);
    expect(kept.json().reviewers).toEqual([
      { userId: first.user, priority: 1, effectiveFrom: start, effectiveTo: end },
      { userId: second.user, priority: 2, effectiveFrom: today, effectiveTo: null },
    ]);
    expect((await shown()).map((r) => [r.userId, r.periodStatus])).toEqual([
      [first.user, 'IN_FORCE'],
      [second.user, 'IN_FORCE'],
    ]);

    const refused = async (entry: Entry) => {
      const res = await setList([entry]);
      return [res.statusCode, res.json().error];
    };
    expect(await refused({ userId: first.user, priority: 1, effectiveFrom: end, effectiveTo: end })).toEqual([422, 'INVALID_PERIOD']);
    expect(await refused({ userId: first.user, priority: 1, effectiveTo: addDays(today, -1) })).toEqual([422, 'INVALID_PERIOD']);
    expect(await refused({ userId: first.user, priority: 1, effectiveFrom: '01/12/2026' })).toEqual([400, 'INVALID_REQUEST']);
    // Nothing changed by the refusals.
    expect((await shown()).map((r) => [r.userId, r.effectiveFrom, r.effectiveTo])).toEqual([
      [first.user, start, end],
      [second.user, today, null],
    ]);

    const audit = await h.one<{ before_values: { operational: { reviewers: Entry[] } }; after_values: { operational: { reviewers: Entry[] } } }>(
      `select before_values, after_values from audit_event where company_id = $1 and resource_code = 'workflow_routing' and action = 'SET_FALLBACK' order by occurred_at desc limit 1`,
      [A.id],
    );
    expect(audit.before_values.operational.reviewers).toEqual([{ userId: first.user, priority: 1, effectiveFrom: start, effectiveTo: end }]);
    expect(audit.after_values.operational.reviewers).toEqual(kept.json().reviewers);
  });

  it('FR-003: an entry written without dates starts on the business date it is written; the database refuses a period that does not end after it starts', async () => {
    const kind = 'leave_request';
    await h.db.query(`insert into workflow_fallback_reviewer (company_id, kind, user_id, priority, active) values ($1, $2, $3, 1, true)`, [A.id, kind, second.user]);
    const row = await h.one<{ first_day: string; end_day: string | null }>(
      `select to_char(effective_from, 'YYYY-MM-DD') as first_day, effective_to::text as end_day from workflow_fallback_reviewer where company_id = $1 and kind = $2 and user_id = $3`,
      [A.id, kind, second.user],
    );
    expect(row).toEqual({ first_day: today, end_day: null });
    await expectSqlError(
      h.db.query(`update workflow_fallback_reviewer set effective_to = effective_from where company_id = $1 and kind = $2 and user_id = $3`, [A.id, kind, second.user]),
      CHECK_VIOLATION,
    );
  });
});

describe('0320 and 0321 on a database that already has rules and lists', () => {
  let old: TestDatabase | null = null;
  let db: pg.Client;
  let company: string;
  let user: string;

  beforeAll(async () => {
    old = await startEmptyTestDatabase();
    if (!old) return; // only TEST_DATABASE_URL is set: this run cannot create databases
    db = old.client;
    await migrate(db, { before: '0320' });
    company = (await db.query<{ id: string }>(`insert into company (code, name, active) values ('UP_0321', 'Upgrade check (synthetic)', true) returning id`)).rows[0]!.id;
    user = (await db.query<{ id: string }>(`insert into user_account (account_key, active) values ('up.0321.reviewer', true) returning id`)).rows[0]!.id;
    // Two entries as earlier releases wrote them: one created on 10 March (Asia/Kolkata), one at 20:00 UTC that evening, 11 March there.
    await db.query(
      `insert into workflow_fallback_reviewer (company_id, kind, user_id, priority, active, created_at) values
         ($1, 'leave_request', $2, 1, true, '2026-03-10T10:00:00Z'), ($1, 'profile_change', $2, 1, false, '2026-03-10T20:00:00Z')`,
      [company, user],
    );
    // The four timed rules and one rule of the same event, as provisioning wrote them before 0320.
    for (const [code, eventType, selector] of [
      ['APPROVAL_REMINDER', 'APPROVAL_REMINDER', 'ASSIGNED_REVIEWER'],
      ['APPROVAL_ESCALATION', 'APPROVAL_ESCALATION', 'FALLBACK_REVIEWERS'],
      ['CONFIRMATION_DUE', 'CONFIRMATION_DUE', 'SUBJECT_MANAGER'],
      ['CONFIRMATION_DUE_HR', 'CONFIRMATION_DUE', 'FALLBACK_REVIEWERS'],
      ['CONFIRMATION_OVERDUE', 'CONFIRMATION_OVERDUE', 'SUBJECT_MANAGER'],
    ]) {
      const template = (
        await db.query<{ id: string }>(
          `insert into notification_template (company_id, code, revision, language, channel, subject_template, body_template, approved_placeholders, active)
           values ($1, $2, 1, 'en', 'IN_APP', 'Synthetic', 'Synthetic wording', '{}', true) returning id`,
          [company, code],
        )
      ).rows[0]!.id;
      await db.query(
        `insert into notification_rule (company_id, code, revision, event_type, channel, recipient_selector, template_code, template_revision, template_id, optional_event, effective_from, active)
         values ($1, $2, 1, $3, 'IN_APP', $4, $2, 1, $5, false, now(), true)`,
        [company, code, eventType, selector, template],
      );
    }
    await migrate(db);
  });

  afterAll(async () => {
    await old?.stop();
  });

  it('FR-003: every existing entry is valid from the business date it was created, with no end', async () => {
    if (!old) return;
    const rows = (
      await db.query<{ kind: string; first_day: string; end_day: string | null }>(
        `select kind, to_char(effective_from, 'YYYY-MM-DD') as first_day, effective_to::text as end_day from workflow_fallback_reviewer where company_id = $1 order by kind`,
        [company],
      )
    ).rows;
    expect(rows).toEqual([
      { kind: 'leave_request', first_day: '2026-03-10', end_day: null },
      { kind: 'profile_change', first_day: '2026-03-11', end_day: null },
    ]);
  });

  it('FR-085, BR-031: existing timed rules keep the timing the code used (DF03, DF11), and no other rule gets any', async () => {
    if (!old) return;
    const rows = (
      await db.query<{ code: string; wait: number | null; lead: string | null; every: number | null }>(
        `select code, wait_business_days as wait, lead_days::text as lead, overdue_every_days as every from notification_rule where company_id = $1 order by code`,
        [company],
      )
    ).rows;
    expect(rows).toEqual([
      { code: 'APPROVAL_ESCALATION', wait: 5, lead: null, every: null },
      { code: 'APPROVAL_REMINDER', wait: 2, lead: null, every: null },
      { code: 'CONFIRMATION_DUE', wait: null, lead: '{30,7,1,0}', every: null },
      { code: 'CONFIRMATION_DUE_HR', wait: null, lead: null, every: null },
      { code: 'CONFIRMATION_OVERDUE', wait: null, lead: null, every: 7 },
    ]);
  });
});
