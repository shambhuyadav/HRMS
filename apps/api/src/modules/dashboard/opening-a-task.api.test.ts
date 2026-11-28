// FR-060 Manager work queue, acceptance "Opening a pending task does not approve it; ... dashboard counts reconcile to the queue".
// A manager opens a real pending leave task through every read a reviewer uses (the leave queue, the dashboard task list and
// widget, the request detail, the balances, the team member detail and the attached evidence). Reading must leave the task and
// the request pending, record no decision, and leave every count as it was. Only the decision itself may move them.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import { leaveTasks, mondayAfter } from '../workflow/leave-tasks.fixtures.js';

let h: Harness;
let A: Company;
let hr: TestActor;
let manager: TestActor;
let employeeId: string;
let employeeSelf: TestActor;

const syntheticPdf = () => Buffer.from(`%PDF-1.4\n% synthetic medical note ${uniq('note')}\n%%EOF\n`, 'latin1').toString('base64');

interface PendingWork {
  requestId: string;
  documentId: string;
}

/** The employee's own leave request with an attached document, waiting for the manager (the ordinary submission path). */
async function submitLeaveWithEvidence(): Promise<PendingWork> {
  const upload = await h.call(employeeSelf, 'POST', `/v1/employees/${employeeId}/documents`, { documentType: 'GENERAL', fileName: 'medical-note.pdf', contentBase64: syntheticPdf() });
  expect(upload.statusCode, upload.body).toBe(201);
  const documentId = upload.json().id as string;
  const day = mondayAfter(30);
  const submitted = await h.call(employeeSelf, 'POST', '/v1/leave/requests', { leaveType: 'UNPAID', startDate: day, endDate: day, evidenceDocumentIds: [documentId] });
  expect(submitted.statusCode, submitted.body).toBe(201);
  return { requestId: submitted.json().requestId as string, documentId };
}

/** Everything a decision would change, read straight from the database: request, transaction, approval instance and task. */
async function workflowStateOf(requestId: string) {
  return (
    await h.db.query(
      `select lr.state as "requestState", lr.version as "requestVersion",
              bt.state as "transactionState", bt.version as "transactionVersion", bt.revision as "transactionRevision",
              i.state as "instanceState", t.id as "taskId", t.state as "taskState", t.decided_at as "decidedAt", t.version as "taskVersion",
              (select count(*)::int from approval_decision d where d.company_id = t.company_id and d.task_id = t.id) as "decisionCount"
         from leave_request lr
         join business_transaction bt on bt.company_id = lr.company_id and bt.id = lr.transaction_id
         join approval_instance i on i.company_id = bt.company_id and i.transaction_id = bt.id
         join approval_task t on t.company_id = i.company_id and t.instance_id = i.id
        where lr.id = $1
        order by t.created_at`,
      [requestId],
    )
  ).rows;
}

/** The company's audit actions and outbox topics: a decision would add an audit action and a `leave.decided` event. */
async function recordedTrail() {
  const audit = (await h.db.query<{ id: string; action: string }>(`select id, action from audit_event where company_id = $1`, [A.id])).rows;
  const outbox = (await h.db.query<{ topic: string }>(`select topic from outbox_event where company_id = $1 order by id`, [A.id])).rows;
  return { audit, outboxTopics: outbox.map((row) => row.topic) };
}

/** The three counts FR-060 says must reconcile: the leave queue, the dashboard task list and the dashboard widget. */
async function managerCounts() {
  const queue = await h.call(manager, 'GET', '/v1/leave/tasks');
  expect(queue.statusCode, queue.body).toBe(200);
  const dashboardTasks = await h.call(manager, 'GET', '/v1/dashboard/tasks');
  expect(dashboardTasks.statusCode, dashboardTasks.body).toBe(200);
  const dashboard = await h.call(manager, 'GET', '/v1/dashboard');
  expect(dashboard.statusCode, dashboard.body).toBe(200);
  const taskWidget = (dashboard.json().widgets as { code: string; status: string; value?: number }[]).find((widget) => widget.code === 'MY_TASKS');
  expect(taskWidget?.status).toBe('OK');
  return { queue: (queue.json().items as unknown[]).length, dashboardTasks: dashboardTasks.json().total as number, dashboardWidget: taskWidget!.value };
}

/** Every read a reviewer makes while looking at the task, each checked to show the task it opened. */
async function openTaskThroughEveryRead(work: PendingWork, taskId: string) {
  const queue = (await h.call(manager, 'GET', '/v1/leave/tasks')).json().items as { taskId: string; summary: { requestId: string; evidence: { documentId: string }[] } }[];
  const queued = queue.find((item) => item.taskId === taskId);
  expect(queued?.summary.requestId).toBe(work.requestId);
  expect(queued?.summary.evidence.map((file) => file.documentId)).toEqual([work.documentId]);

  const priorityList = (await h.call(manager, 'GET', '/v1/dashboard/tasks')).json().items as { taskId: string; kind: string }[];
  expect(priorityList.find((item) => item.taskId === taskId)?.kind).toBe('leave_request');

  expect((await h.call(manager, 'GET', '/v1/dashboard')).statusCode).toBe(200);

  const requests = (await h.call(manager, 'GET', `/v1/employees/${employeeId}/leave-requests`)).json().items as { id: string; state: string }[];
  expect(requests.find((request) => request.id === work.requestId)?.state).toBe('SUBMITTED');

  expect((await h.call(manager, 'GET', `/v1/employees/${employeeId}/leave-balances`)).statusCode).toBe(200);
  expect((await h.call(manager, 'GET', `/v1/my-team/${employeeId}`)).statusCode).toBe(200);

  const evidence = await h.call(manager, 'GET', `/v1/leave/requests/${work.requestId}/evidence/${work.documentId}/content`);
  expect(evidence.statusCode, evidence.body).toBe(200);
}

beforeAll(async () => {
  h = await startHarness();
  A = await h.makeCompany();
  hr = await h.actor(A, 'HR_ADMINISTRATOR');
  const world = leaveTasks(h, A, hr);
  await world.activatePolicies();
  const managerEmployeeId = await world.employee();
  manager = await h.actor(A, 'REPORTING_MANAGER', { employeeId: managerEmployeeId });
  employeeId = await world.employee(managerEmployeeId);
  employeeSelf = await h.actor(A, 'EMPLOYEE', { employeeId });
});

afterAll(async () => {
  await h?.stop();
});

describe('opening a pending task (FR-060 Manager work queue)', () => {
  it('FR-060: opening and reading a pending leave task leaves it pending, records no decision and leaves the counts unchanged', async () => {
    const work = await submitLeaveWithEvidence();
    const stateBefore = await workflowStateOf(work.requestId);
    expect(stateBefore).toEqual([
      expect.objectContaining({ requestState: 'SUBMITTED', transactionState: 'SUBMITTED', instanceState: 'ACTIVE', taskState: 'PENDING', decidedAt: null, decisionCount: 0 }),
    ]);
    const taskId = stateBefore[0]!.taskId as string;
    const countsBefore = await managerCounts();
    // "Dashboard counts reconcile to the queue": all three show this one task before anything is opened.
    expect(countsBefore).toEqual({ queue: 1, dashboardTasks: 1, dashboardWidget: 1 });
    const trailBefore = await recordedTrail();

    // Opened twice: a reviewer often comes back to a task, and a second look must not count as acting on it either.
    await openTaskThroughEveryRead(work, taskId);
    await openTaskThroughEveryRead(work, taskId);

    expect(await workflowStateOf(work.requestId)).toEqual(stateBefore);
    expect(await managerCounts()).toEqual(countsBefore);
    const trailAfter = await recordedTrail();
    expect(trailAfter.outboxTopics).toEqual(trailBefore.outboxTopics);
    // The attachment reads are audited as reads (FR-106); nothing else is recorded, so no decision is either.
    const earlierAuditIds = new Set(trailBefore.audit.map((event) => event.id));
    const addedAuditActions = trailAfter.audit.filter((event) => !earlierAuditIds.has(event.id)).map((event) => event.action);
    expect(addedAuditActions).toEqual(['READ_CONTENT', 'READ_CONTENT']);

    // The task is still the manager's to decide, and only that decision moves the request and the counts.
    const decided = await h.call(manager, 'POST', `/v1/leave/tasks/${taskId}/decision`, { decision: 'APPROVE', idempotencyKey: uniq('open-task-key-') });
    expect(decided.statusCode, decided.body).toBe(200);
    expect(await workflowStateOf(work.requestId)).toEqual([expect.objectContaining({ requestState: 'APPROVED', instanceState: 'APPROVED', taskState: 'APPROVED', decisionCount: 1 })]);
    expect(await managerCounts()).toEqual({ queue: 0, dashboardTasks: 0, dashboardWidget: 0 });
    expect((await recordedTrail()).outboxTopics).toContain('leave.decided');
  });
});
