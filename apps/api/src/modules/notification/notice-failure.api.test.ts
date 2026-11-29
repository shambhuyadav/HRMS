// A committed approval stands when its notice fails (FR-061 "delivery failure is visible and does not reverse an already committed
// business approval"; FR-085 "Business approval succeeds even when notification delivery fails"; BR-034; DF12). The claimant's
// decision notice is made to fail at delivery: its template is given a placeholder the event never carries, written past the service
// since no rule revision may approve one, so rendering blocks with MISSING_PLACEHOLDER (dispatcher.ts render). Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import { dispatchOutbox } from './dispatcher.js';

let h: Harness;
let A: Company;
let hr: TestActor;
let support: TestActor;
let manager: TestActor;
let employee: TestActor;
let employeeEmp: string;

const mondayAfter = (days: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** What the approval committed: the request's state, its consumption, the instance and the recorded decision. */
const committed = (requestId: string) =>
  h.one<{ state: string; consumed: number; instance: string; decisions: number }>(
    `select lr.state,
            (select count(*)::int from leave_movement m where m.company_id = lr.company_id and m.request_id = lr.id and m.movement_kind = 'CONSUMPTION') as consumed,
            (select i.state from approval_instance i where i.company_id = lr.company_id and i.transaction_id = lr.transaction_id order by i.created_at desc limit 1) as instance,
            (select count(*)::int from approval_decision d join approval_task t on t.company_id = d.company_id and t.id = d.task_id
               join approval_instance i on i.company_id = t.company_id and i.id = t.instance_id where i.transaction_id = lr.transaction_id) as decisions
       from leave_request lr where lr.id = $1`,
    [requestId],
  );
/** The claimant's decision notices for the request, with each delivery attempt's outcome and failure code. */
const decisionNotices = (requestId: string) =>
  h.db
    .query<{ state: string; attempts: { outcome: string; failure: string | null }[] }>(
      `select n.state, (select json_agg(json_build_object('outcome', a.outcome, 'failure', a.failure_code) order by a.attempt_number)
                          from notification_delivery_attempt a where a.company_id = n.company_id and a.notification_id = n.id) as attempts
         from notification n join notification_event e on e.company_id = n.company_id and e.id = n.event_id
        where n.company_id = $1 and n.category = 'LEAVE_DECIDED' and n.recipient_user_id = $2
          and e.transaction_id = (select transaction_id from leave_request where id = $3)`,
      [A.id, employee.user, requestId],
    )
    .then((r) => r.rows);

beforeAll(async () => {
  h = await startHarness();
  A = await h.makeCompany();
  hr = await h.actor(A, 'HR_ADMINISTRATOR');
  support = await h.actor(A, 'SYSTEM_ADMINISTRATOR');
  await h.db.query(`insert into workflow_fallback_reviewer (company_id, kind, user_id, priority, active) values ($1, 'leave_request', $2, 1, true)`, [A.id, hr.user]);
  for (const p of (await h.call(hr, 'GET', '/v1/leave/policies')).json().items) {
    await h.call(hr, 'POST', `/v1/leave/policies/${p.id}/activate`, { expectedVersion: p.version });
  }
  const create = async () => {
    const e = (await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A))).json();
    await h.setStatus(A, e.id, 'ACTIVE_CONFIRMED');
    return e.id as string;
  };
  const managerEmp = await create();
  employeeEmp = await create();
  await h.call(hr, 'POST', `/v1/employees/${employeeEmp}/manager`, { managerEmployeeId: managerEmp, effectiveFrom: '2026-01-05' });
  manager = await h.actor(A, 'REPORTING_MANAGER', { employeeId: managerEmp });
  employee = await h.actor(A, 'EMPLOYEE', { employeeId: employeeEmp });
  await h.call(hr, 'POST', '/v1/leave/adjustments', {
    employeeId: employeeEmp,
    leaveType: 'CASUAL',
    kind: 'OPENING',
    units: '5',
    effectiveDate: '2026-01-05',
    reason: 'Opening (synthetic)',
    idempotencyKey: uniq('open-key-'),
  });
});

afterAll(async () => {
  await h?.stop();
});

describe('a committed approval and its failed notice (FR-061, FR-085)', () => {
  it('FR-061, FR-085: a leave approval stays committed when the claimant’s notice fails; the failure is recorded and visible, and a replay neither rolls back nor sends twice', async () => {
    const day = mondayAfter(20);
    const submitted = await h.call(employee, 'POST', '/v1/leave/requests', { leaveType: 'CASUAL', startDate: day, endDate: day });
    expect(submitted.statusCode, submitted.body).toBe(201);
    const requestId = submitted.json().requestId as string;
    await dispatchOutbox(h.pool);

    // From here the claimant's decision notice needs a value its event never carries.
    await h.db.query(
      `update notification_template set body_template = body_template || ' {{syntheticMissing}}', approved_placeholders = approved_placeholders || '{syntheticMissing}'::text[]
        where company_id = $1 and code = 'LEAVE_DECIDED'`,
      [A.id],
    );
    const task = ((await h.call(manager, 'GET', '/v1/leave/tasks')).json().items as { taskId: string }[])[0]!;
    const decided = await h.call(manager, 'POST', `/v1/leave/tasks/${task.taskId}/decision`, { decision: 'APPROVE', idempotencyKey: uniq('dec-key-') });
    expect(decided.statusCode, decided.body).toBe(200);
    const approved = await committed(requestId);
    expect(approved).toEqual({ state: 'APPROVED', consumed: 1, instance: 'APPROVED', decisions: 1 });

    await dispatchOutbox(h.pool);
    // The notice failed at delivery, with its reason recorded; the business event itself was consumed, not left to retry.
    expect(await decisionNotices(requestId)).toEqual([{ state: 'FAILED', attempts: [{ outcome: 'FAILED', failure: 'MISSING_PLACEHOLDER' }] }]);
    const outbox = await h.one<{ published: boolean; failed: boolean; attempts: number }>(
      `select published_at is not null as published, failed_at is not null as failed, attempts from outbox_event where company_id = $1 and dedupe_key like 'leave.decided:' || $2 || ':%'`,
      [A.id, requestId],
    );
    expect(outbox).toEqual({ published: true, failed: false, attempts: 1 });
    // Visible to support in the delivery log; the claimant's inbox does not show a notice it never received.
    const log = (await h.call(support, 'GET', '/v1/notifications/delivery?state=FAILED&category=LEAVE_DECIDED')).json() as { items: { state: string; lastFailureCode: string; recipientUserId: string }[] };
    expect(log.items).toEqual([expect.objectContaining({ state: 'FAILED', lastFailureCode: 'MISSING_PLACEHOLDER', recipientUserId: employee.user })]);
    expect(((await h.call(employee, 'GET', '/v1/me/notifications')).json().items as { category: string }[]).some((n) => n.category === 'LEAVE_DECIDED')).toBe(false);

    // Nothing was rolled back, and dispatching the event again changes neither the approval nor the notice.
    expect(await committed(requestId)).toEqual(approved);
    await h.db.query(`update outbox_event set published_at = null where company_id = $1 and dedupe_key like 'leave.decided:' || $2 || ':%'`, [A.id, requestId]);
    await dispatchOutbox(h.pool);
    expect(await decisionNotices(requestId)).toEqual([{ state: 'FAILED', attempts: [{ outcome: 'FAILED', failure: 'MISSING_PLACEHOLDER' }] }]);
    expect(await committed(requestId)).toEqual(approved);
    const listed = (await h.call(hr, 'GET', `/v1/employees/${employeeEmp}/leave-requests`)).json().items as { id: string; state: string }[];
    expect(listed.find((r) => r.id === requestId)?.state).toBe('APPROVED');
  });
});
