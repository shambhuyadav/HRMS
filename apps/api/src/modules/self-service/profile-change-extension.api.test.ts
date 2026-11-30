// The work phone extension in the employee's own profile change request over HTTP (FR-059; DF04; DF16; I-89 item 5; decided
// under owner delegation, 6 Nov 2026, finished 30 Nov 2026, docs/03 I-100; 0350). The same maker-checker route as the display
// name and work email: the employee asks to change or clear it, a reviewer from the explicit list approves, and approval applies
// it through the ordinary update path. The listed reviewer here holds only the step's own right, employee.update.operational,
// the least a listed reviewer can hold. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';

let h: Harness;
let A: Company;
let hr: TestActor;
let reviewer: TestActor;

/** The extension the synthetic employees start with. */
const START_EXTENSION = '40217';

interface ReviewTask {
  taskId: string;
  request: { id: string; requested: Record<string, unknown>; currentValues: Record<string, unknown>; recordNow: Record<string, unknown> } | null;
}

const ask = (a: TestActor, body: object) => h.call(a, 'POST', '/v1/me/profile-changes', body);
const decide = (taskId: string, decision: 'APPROVE' | 'REJECT') =>
  h.call(reviewer, 'POST', `/v1/profile-changes/tasks/${taskId}/decision`, { decision, idempotencyKey: uniq('ext-key-'), ...(decision === 'REJECT' ? { reason: 'Synthetic rejection' } : {}) });
const extensionOf = async (employeeId: string) => (await h.call(hr, 'GET', `/v1/employees/${employeeId}`)).json().workPhoneExtension as string | null;

/** The reviewer's task for one request. */
async function taskFor(requestId: string): Promise<ReviewTask> {
  const tasks = (await h.call(reviewer, 'GET', '/v1/profile-changes/tasks/mine')).json().items as ReviewTask[];
  const task = tasks.find((t) => t.request?.id === requestId);
  if (!task) throw new Error(`No review task for request ${requestId}`);
  return task;
}

/** An active employee with the given extension (null: none), and their own sign-in. */
async function employeeWith(extension: string | null) {
  const created = await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A, extension === null ? {} : { workPhoneExtension: extension }));
  expect(created.statusCode, created.body).toBe(201);
  const id = created.json().id as string;
  await h.setStatus(A, id, 'ACTIVE_CONFIRMED');
  return { id, actor: await h.actor(A, 'EMPLOYEE', { employeeId: id }) };
}

beforeAll(async () => {
  h = await startHarness();
  A = await h.makeCompany();
  hr = await h.actor(A, 'HR_ADMINISTRATOR');
  // The least a listed reviewer can hold: the step's own right, company-wide, and nothing else.
  reviewer = await h.customActor(A, { scope: 'COMPANY', permissions: ['employee.update.operational'] });
  const listed = await h.call(hr, 'PUT', '/v1/workflows/profile_change/fallback-reviewers', { reviewers: [{ userId: reviewer.user, priority: 1 }] });
  expect(listed.statusCode, listed.body).toBe(200);
});

afterAll(async () => {
  await h?.stop();
});

describe('the work phone extension in a profile change request (FR-059, DF04, DF16; I-100)', () => {
  it('FR-059: an employee asks for a new work phone extension with another field; a reviewer holding only employee.update.operational approves and the ordinary update path applies both', async () => {
    const { id, actor } = await employeeWith(START_EXTENSION);
    const asked = await ask(actor, { displayName: 'Synthetic Extension Asker', workPhoneExtension: ' 51234 ' });
    expect(asked.statusCode, asked.body).toBe(201);
    // Trimmed, as the record trims it.
    expect(asked.json().requested).toEqual({ displayName: 'Synthetic Extension Asker', workPhoneExtension: '51234' });
    expect(await extensionOf(id)).toBe(START_EXTENSION); // nothing changes before the decision

    const approved = await decide((await taskFor(asked.json().requestId)).taskId, 'APPROVE');
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().state).toBe('APPROVED');
    expect(await extensionOf(id)).toBe('51234');
    // The record's own audit, by the reviewer, both values in the operational group.
    const audit = await h.one<{ actor_user_id: string; before_values: unknown; after_values: unknown }>(
      `select actor_user_id, before_values, after_values from audit_event
        where company_id = $1 and resource_code = 'employee' and record_key = $2 and action = 'UPDATE' order by occurred_at desc limit 1`,
      [A.id, id],
    );
    expect(audit).toEqual({
      actor_user_id: reviewer.user,
      before_values: { operational: { displayName: 'Synthetic Person', workPhoneExtension: START_EXTENSION } },
      after_values: { operational: { displayName: 'Synthetic Extension Asker', workPhoneExtension: '51234' } },
    });
    const own = (await h.call(actor, 'GET', `/v1/employees/${id}/profile-changes`)).json().items;
    expect(own[0]).toMatchObject({ state: 'APPROVED', requested: { workPhoneExtension: '51234' } });
  });

  it('FR-059: an employee asks to clear the work phone extension with null; approval leaves the record without one', async () => {
    const { id, actor } = await employeeWith(START_EXTENSION);
    const asked = await ask(actor, { workPhoneExtension: null });
    expect(asked.statusCode, asked.body).toBe(201);
    expect(asked.json().requested).toEqual({ workPhoneExtension: null });
    const stored = await h.one<{ requested: unknown }>(`select requested from profile_change_request where id = $1`, [asked.json().requestId]);
    expect(stored.requested).toEqual({ workPhoneExtension: null });

    expect((await decide((await taskFor(asked.json().requestId)).taskId, 'APPROVE')).json().state).toBe('APPROVED');
    expect(await extensionOf(id)).toBeNull();

    // A value left blank asks the same, as the record's own rule reads it.
    const other = await employeeWith(START_EXTENSION);
    const blank = await ask(other.actor, { workPhoneExtension: '   ' });
    expect(blank.statusCode, blank.body).toBe(201);
    expect(blank.json().requested).toEqual({ workPhoneExtension: null });
    expect((await h.call(other.actor, 'POST', `/v1/profile-changes/${blank.json().requestId}/withdraw`)).json().state).toBe('WITHDRAWN');
  });

  it('FR-059: a work phone extension that is not 1 to 8 digits is refused with the record’s own code, and nothing is requested', async () => {
    const { id, actor } = await employeeWith(START_EXTENSION);
    for (const bad of ['12a4', '123456789', '+91', '12-34', '40 217']) {
      const res = await ask(actor, { workPhoneExtension: bad });
      expect(res.statusCode, `${bad}: ${res.body}`).toBe(422);
      expect(res.json().error).toBe('INVALID_WORK_PHONE_EXTENSION');
    }
    // A bad extension refuses the whole request, the other field with it.
    expect((await ask(actor, { displayName: 'Synthetic Other Name', workPhoneExtension: '12a4' })).json().error).toBe('INVALID_WORK_PHONE_EXTENSION');
    // Longer than any extension with spaces around it: the schema refuses it before the rule.
    expect((await ask(actor, { workPhoneExtension: '1'.repeat(21) })).statusCode).toBe(400);
    expect((await h.call(actor, 'GET', `/v1/employees/${id}/profile-changes`)).json().items).toEqual([]);
    expect(await extensionOf(id)).toBe(START_EXTENSION);
  });

  it('FR-059: a work phone extension equal to the record is NO_CHANGE, and so is clearing one the record does not have', async () => {
    const holder = await employeeWith(START_EXTENSION);
    for (const same of [START_EXTENSION, ` ${START_EXTENSION} `]) {
      const res = await ask(holder.actor, { workPhoneExtension: same });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error).toBe('NO_CHANGE');
    }
    const without = await employeeWith(null);
    expect((await ask(without.actor, { workPhoneExtension: null })).json().error).toBe('NO_CHANGE');
    expect((await ask(without.actor, { workPhoneExtension: '' })).json().error).toBe('NO_CHANGE');

    // Beside a real change, the unchanged extension is left out of the request.
    const mixed = await ask(holder.actor, { displayName: 'Synthetic Unchanged Extension', workPhoneExtension: START_EXTENSION });
    expect(mixed.statusCode, mixed.body).toBe(201);
    expect(mixed.json().requested).toEqual({ displayName: 'Synthetic Unchanged Extension' });
    expect((await h.call(holder.actor, 'POST', `/v1/profile-changes/${mixed.json().requestId}/withdraw`)).json().state).toBe('WITHDRAWN');
  });

  it('FR-059: a rejected work phone extension request leaves the record unchanged', async () => {
    const { id, actor } = await employeeWith(START_EXTENSION);
    const asked = await ask(actor, { workPhoneExtension: '99' });
    expect(asked.statusCode, asked.body).toBe(201);
    const rejected = await decide((await taskFor(asked.json().requestId)).taskId, 'REJECT');
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(rejected.json().state).toBe('REJECTED');
    expect(await extensionOf(id)).toBe(START_EXTENSION);
    const updates = await h.one<{ n: string }>(`select count(*) as n from audit_event where company_id = $1 and resource_code = 'employee' and record_key = $2 and action = 'UPDATE'`, [A.id, id]);
    expect(Number(updates.n)).toBe(0);
  });

  it('FR-059: the reviewer’s list shows the requested work phone extension beside its value at request and the record now', async () => {
    const { id, actor } = await employeeWith(START_EXTENSION);
    const asked = await ask(actor, { workPhoneExtension: '7' });
    expect(asked.statusCode, asked.body).toBe(201);
    // HR changes the record after the request: the reviewer sees both values.
    const version = (await h.call(hr, 'GET', `/v1/employees/${id}`)).json().version as number;
    const changed = await h.call(hr, 'PATCH', `/v1/employees/${id}`, { expectedVersion: version, workPhoneExtension: '86420' });
    expect(changed.statusCode, changed.body).toBe(200);

    const task = await taskFor(asked.json().requestId);
    expect(task.request).toMatchObject({
      requested: { workPhoneExtension: '7' },
      currentValues: { workPhoneExtension: START_EXTENSION },
      recordNow: { workPhoneExtension: '86420' },
    });
    expect((await decide(task.taskId, 'REJECT')).json().state).toBe('REJECTED');
  });

  it('FR-059: the database refuses a profile change request row whose work phone extension breaks the digits rule (0350 check)', async () => {
    const { id } = await employeeWith(START_EXTENSION);
    const insert = (requested: string) =>
      h.db.query(
        `insert into profile_change_request (company_id, employee_id, transaction_id, requested, current_values, state)
         values ($1, $2, gen_random_uuid(), $3::jsonb, '{}', 'WITHDRAWN')`,
        [A.id, id, requested],
      );
    const refused = [
      '{"workPhoneExtension": "12a4"}',
      '{"workPhoneExtension": "123456789"}',
      '{"workPhoneExtension": ""}',
      '{"workPhoneExtension": " 4021"}',
      '{"workPhoneExtension": 4021}',
      '{"workPhoneExtension": "4021", "dateOfBirth": "1990-01-01"}',
    ];
    for (const requested of refused) {
      await expect(insert(requested), requested).rejects.toMatchObject({ code: '23514', constraint: 'profile_change_request_requested_check' });
    }
    // The rule's own values pass the check. Rolled back: these rows have no transaction behind them.
    await h.db.query('begin');
    try {
      for (const requested of ['{"workPhoneExtension": "40217"}', '{"workPhoneExtension": null}', '{"displayName": "Synthetic Name", "workEmail": "syn@example.test"}']) {
        await insert(requested);
      }
    } finally {
      await h.db.query('rollback');
    }
  });
});
