// What a claim keeps from its earlier revisions and who reads it (FR-072, FR-074, BR-017, DF02, DF06; docs/03 I-94, decided under owner
// delegation, 6 Nov 2026): an earlier revision's lines, decided amounts and receipts read back under the claim's own read rules
// (item 1), the receipt links of a submitted revision frozen in the database (item 2, migration 0330), and a reviewer who holds the
// same role, duties and scope as the assigned one but no task on the claim (FR-072 "Unassigned reviewers are denied").
// Synthetic INR amounts; dates relative to today; limits are the provisioned DF06 values.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHECK_VIOLATION, uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import type { PermissionKey } from '../access/baseline.js';

let h: Harness;
let A: Company;
let hr: TestActor;
let manager: TestActor;
let managerEmp: string;
/** Two reviewers with the same role, duties and company scope, first and second on the fallback list (the financial step's route). */
let firstReviewer: TestActor;
let secondReviewer: TestActor;

// Deciding and reading duties of an expense reviewer, without the payment read duty: a payment operator reads every submitted claim
// (DF02), so holding it would hide what this file is about.
const REVIEWER: PermissionKey[] = [
  'expense.read.operational',
  'expense.read.reason',
  'expense.view_receipt.receipt',
  'expense.manager_decide.operational',
  'expense.finance_decide.operational',
  'expense.high_value_decide.operational',
];
/** The provisioned policy's submission window is 30 days, so an expense this old is flagged as late. */
const DAYS_PAST_SUBMISSION_WINDOW = 40;
const RECENT_EXPENSE_DAYS_AGO = 3;
/** The provisioned high-value threshold is 50,000: ten travel lines at the 5,000 travel limit and one more line pass it. */
const TRAVEL_LINES_TO_PASS_THRESHOLD = 10;
const SUBMITTED_RECEIPTS_FROZEN = 'receipts of a submitted expense revision are immutable';

const daysAgo = (n: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};
const receiptBytes = () => `%PDF-1.4\n% synthetic history receipt ${uniq('h')}\n%%EOF\n`;
const upload = async (a: TestActor, bytes = receiptBytes()) => {
  const res = await h.call(a, 'POST', '/v1/expense/receipts', { fileName: 'r.pdf', contentBase64: Buffer.from(bytes).toString('base64') });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().receiptId as string;
};
const line = async (a: TestActor, category: string, amount: string, extra: Record<string, unknown> = {}) => ({
  category,
  expenseDate: daysAgo(RECENT_EXPENSE_DAYS_AGO),
  merchant: 'Synthetic Merchant',
  grossAmount: amount,
  claimedAmount: amount,
  description: `${category} (synthetic)`,
  receipt: { receiptId: await upload(a) },
  ...extra,
});
const draft = async (a: TestActor, lines: object[], purpose: string) => {
  const res = await h.call(a, 'POST', '/v1/expense/claims', { purpose, currency: 'INR', lines });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().claimId as string;
};
const view = async (a: TestActor, id: string) => (await h.call(a, 'GET', `/v1/expense/claims/${id}`)).json();
const history = (a: TestActor, id: string) => h.call(a, 'GET', `/v1/expense/claims/${id}/revisions`);
const submit = async (a: TestActor, id: string) => {
  const res = await h.call(a, 'POST', `/v1/expense/claims/${id}/submit`, { expectedVersion: (await view(a, id)).version });
  expect(res.statusCode, res.body).toBe(200);
};
const revise = async (a: TestActor, id: string, purpose: string, lines: object[]) => {
  const res = await h.call(a, 'PUT', `/v1/expense/claims/${id}`, { expectedVersion: (await view(a, id)).version, purpose, currency: 'INR', lines });
  expect(res.statusCode, res.body).toBe(200);
};
const transactionOf = async (claimId: string) => (await h.one<{ transaction_id: string }>(`select transaction_id from expense_claim where id = $1`, [claimId])).transaction_id;
const taskOf = async (a: TestActor, claimId: string) => {
  const transactionId = await transactionOf(claimId);
  return ((await h.call(a, 'GET', '/v1/expense/tasks')).json().items as { taskId: string; transactionId: string }[]).find((t) => t.transactionId === transactionId)?.taskId;
};
const decide = async (a: TestActor, claimId: string, body: Record<string, unknown>) => {
  const res = await h.call(a, 'POST', `/v1/expense/tasks/${await taskOf(a, claimId)}/decision`, { idempotencyKey: uniq('history-key-'), ...body });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { state: string };
};
const receipt = (a: TestActor, lineId: string) => h.call(a, 'GET', `/v1/expense/lines/${lineId}/receipt`);
const receiptLinkOf = async (lineId: string) => (await h.one<{ id: string }>(`select id from expense_receipt where line_id = $1`, [lineId])).id;

/** A claimant of their own, reporting to the one manager, so what their other claims hold stays out of a test. */
async function claimant() {
  const e = (await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A))).json();
  await h.setStatus(A, e.id, 'ACTIVE_CONFIRMED');
  await h.call(hr, 'POST', `/v1/employees/${e.id}/manager`, { managerEmployeeId: managerEmp, effectiveFrom: '2026-01-05' });
  return h.actor(A, 'EMPLOYEE', { employeeId: e.id });
}

beforeAll(async () => {
  h = await startHarness();
  A = await h.makeCompany();
  hr = await h.actor(A, 'HR_ADMINISTRATOR');
  firstReviewer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: REVIEWER });
  secondReviewer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: REVIEWER });
  await h.db.query(`insert into workflow_fallback_reviewer (company_id, kind, user_id, priority, active) values ($1, 'expense_claim', $2, 1, true), ($1, 'expense_claim', $3, 2, true)`, [
    A.id,
    firstReviewer.user,
    secondReviewer.user,
  ]);
  const managerRow = (await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A))).json();
  await h.setStatus(A, managerRow.id, 'ACTIVE_CONFIRMED');
  managerEmp = managerRow.id;
  manager = await h.actor(A, 'REPORTING_MANAGER', { employeeId: managerEmp, extra: ['expense.view_receipt.receipt'] });
  const policy = (await h.call(hr, 'GET', '/v1/expense/policies')).json().items[0];
  expect((await h.call(hr, 'POST', `/v1/expense/policies/${policy.id}/activate`, { expectedVersion: policy.version })).statusCode).toBe(200);
});

afterAll(async () => {
  await h?.stop();
});

describe('an earlier revision read back (FR-072, FR-074; I-94 item 1)', () => {
  const FIRST_PURPOSE = 'Conference trip as first reviewed (synthetic)';
  const CORRECTED_PURPOSE = 'Conference trip as corrected (synthetic)';
  const CLAIMANT_REASON = 'Was travelling (synthetic)';
  const CLEARANCE_REASON = 'Late but genuine (synthetic)';
  let employee: TestActor;
  let claimId: string;
  let firstReceiptBytes: string;
  let firstReceiptId: string;

  // Revision 1 is approved line by line at the financial step and returned at the high-value step, so it keeps decided amounts; the
  // claimant then corrects it and revision 2 is submitted.
  beforeAll(async () => {
    employee = await claimant();
    firstReceiptBytes = receiptBytes();
    firstReceiptId = await upload(employee, firstReceiptBytes);
    const travel: object[] = [];
    for (let i = 0; i < TRAVEL_LINES_TO_PASS_THRESHOLD; i++) {
      // The first line carries the receipt whose content is checked below; the others get one each.
      const ownReceipt = i === 0 ? { receipt: { receiptId: firstReceiptId } } : {};
      travel.push(await line(employee, 'TRAVEL', '5000', ownReceipt));
    }
    const late = await line(employee, 'OTHER', '50', { expenseDate: daysAgo(DAYS_PAST_SUBMISSION_WINDOW), exceptionReason: CLAIMANT_REASON });
    claimId = await draft(employee, [...travel, late], FIRST_PURPOSE);
    await submit(employee, claimId);
    expect((await decide(manager, claimId, { decision: 'APPROVE' })).state).toBe('FINANCE_PENDING');
    const lines = (await view(firstReviewer, claimId)).lines as { id: string; claimedAmount: string; exceptionFlags: string[] }[];
    const amounts = lines.map((l) => ({ lineId: l.id, allowedAmount: l.claimedAmount, ...(l.exceptionFlags.length > 0 ? { reason: CLEARANCE_REASON } : {}) }));
    expect((await decide(firstReviewer, claimId, { decision: 'APPROVE', lines: amounts })).state).toBe('HIGH_VALUE_PENDING');
    // The high-value step goes to the next reviewer on the list, never the one who set the amounts.
    expect((await decide(secondReviewer, claimId, { decision: 'RETURN', reason: 'Split the conference costs (synthetic)' })).state).toBe('RETURNED');
    await revise(employee, claimId, CORRECTED_PURPOSE, [await line(employee, 'OTHER', '90')]);
    await submit(employee, claimId);
  });

  it('FR-072, FR-074: each earlier revision comes back with its summary, its lines, the amounts decided on them and its receipts', async () => {
    const res = await history(manager, claimId);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ claimId, currency: 'INR', currentRevision: 2 });
    expect(body.items).toHaveLength(1);
    const [first] = body.items;
    expect(first).toMatchObject({ revision: 1, purpose: FIRST_PURPOSE, claimedTotal: '50050.00', policyCode: expect.any(String) });
    expect(first.lines).toHaveLength(TRAVEL_LINES_TO_PASS_THRESHOLD + 1);
    expect(first.lines[0]).toMatchObject({ sequence: 1, category: 'TRAVEL', claimedAmount: '5000.0000', approvedAmount: '5000.0000', receiptPresent: true, receiptScanState: 'CLEAN' });
    expect(first.lines[TRAVEL_LINES_TO_PASS_THRESHOLD]).toMatchObject({ category: 'OTHER', approvedAmount: '50.0000', exceptionFlags: ['LATE_SUBMISSION'] });
    // The current revision stays the claim's own read, unchanged.
    const current = await view(manager, claimId);
    expect(current.purpose).toBe(CORRECTED_PURPOSE);
    expect(current.lines).toHaveLength(1);
    expect(current.revisions.map((r: { revision: number }) => r.revision)).toEqual([1, 2]);
  });

  it('FR-072, FR-074: an earlier revision\'s receipt opens through the receipt route, released only and audited', async () => {
    const lineId = (await history(manager, claimId)).json().items[0].lines[0].id as string;
    const opened = await receipt(manager, lineId);
    expect(opened.statusCode).toBe(200);
    expect(opened.rawPayload.toString()).toBe(firstReceiptBytes);
    const reads = await h.one<{ n: number }>(
      `select count(*)::int as n from audit_event where company_id = $1 and resource_code = 'expense_receipt' and action = 'READ_CONTENT' and record_key = $2 and actor_user_id = $3`,
      [A.id, firstReceiptId, manager.user],
    );
    expect(reads.n).toBe(1);
    // A file the scanner has not released is not served, as for a current line. Uploads are scanned at once in tests and a verdict
    // is final (0040), so the file is set back to waiting for its scan with the guards off.
    await h.db.query(`set session_replication_role = replica`);
    try {
      await h.db.query(`update attachment set scan_state = 'PENDING_SCAN', scan_checked_at = null, scan_finding = null where id = $1`, [firstReceiptId]);
    } finally {
      await h.db.query(`set session_replication_role = origin`);
    }
    const refused = await receipt(manager, lineId);
    expect([refused.statusCode, refused.json().error]).toEqual([409, 'FILE_NOT_RELEASED']);
    expect((await history(manager, claimId)).json().items[0].lines[0].receiptScanState).toBe('PENDING_SCAN');
  });

  it('FR-072, FR-074, DF02, DF06: the reasons and receipt ids follow the claim\'s own rules', async () => {
    const lastLine = (body: { items: { lines: Record<string, unknown>[] }[] }) => body.items[0]!.lines[TRAVEL_LINES_TO_PASS_THRESHOLD]!;
    // The reason group shows both reasons to a reviewer; a manager without it and the claimant see neither.
    expect(lastLine((await history(firstReviewer, claimId)).json())).toMatchObject({ exceptionReason: CLAIMANT_REASON, decisionReason: CLEARANCE_REASON });
    for (const reader of [manager, employee]) {
      const shown = lastLine((await history(reader, claimId)).json());
      expect(shown).not.toHaveProperty('exceptionReason');
      expect(shown).not.toHaveProperty('decisionReason');
    }
    // Only the claimant reads back their own receipt ids.
    expect((await history(employee, claimId)).json().items[0].lines[0].receiptId).toBe(firstReceiptId);
    expect((await history(manager, claimId)).json().items[0].lines[0]).not.toHaveProperty('receiptId');
  });

  it('FR-072, FR-074, DF02: whoever cannot read the claim cannot read its history; a claim never returned has none', async () => {
    const colleague = await claimant();
    const reviewerWithoutTask = await h.actor(A, 'HR_ADMINISTRATOR', { extra: REVIEWER });
    const receiptGrantOnly = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ['expense.view_receipt.receipt'] });
    const paymentOperator = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ['expense.read.operational', 'payment.read.operational'] });
    for (const outsider of [colleague, reviewerWithoutTask]) {
      expect((await h.call(outsider, 'GET', `/v1/expense/claims/${claimId}`)).statusCode).toBe(404);
      expect((await history(outsider, claimId)).statusCode).toBe(404);
    }
    expect((await history(receiptGrantOnly, claimId)).statusCode).toBe(403);
    // DF02: a payment operator reads every submitted claim, and so its history.
    expect((await history(paymentOperator, claimId)).statusCode).toBe(200);
    expect((await history(manager, '00000000-0000-4000-8000-000000000001')).statusCode).toBe(404);
    const firstTime = await draft(employee, [await line(employee, 'OTHER', '20')], 'Never returned (synthetic)');
    expect((await history(employee, firstTime)).json()).toMatchObject({ currentRevision: 1, items: [] });
  });
});

describe('the receipt links of a submitted revision are frozen in the database (FR-072, FR-074, BR-017; I-94 item 2)', () => {
  const refusedAsFrozen = (write: Promise<unknown>) => expect(write).rejects.toMatchObject({ code: CHECK_VIOLATION, message: expect.stringContaining(SUBMITTED_RECEIPTS_FROZEN) });
  const firstLineOf = async (a: TestActor, id: string) => (await view(a, id)).lines[0].id as string;

  it('FR-072, FR-074: a direct update, removal or addition of a submitted revision\'s receipt link is refused', async () => {
    const employee = await claimant();
    const claimId = await draft(employee, [await line(employee, 'OTHER', '30')], 'Frozen receipt (synthetic)');
    await submit(employee, claimId);
    const lineId = await firstLineOf(employee, claimId);
    const link = await receiptLinkOf(lineId);
    const spare = await upload(employee);
    await refusedAsFrozen(h.db.query(`update expense_receipt set attachment_id = $2 where id = $1`, [link, spare]));
    await refusedAsFrozen(h.db.query(`delete from expense_receipt where id = $1`, [link]));
    await refusedAsFrozen(h.db.query(`insert into expense_receipt (company_id, line_id, attachment_id) values ($1, $2, $3)`, [A.id, lineId, spare]));
    // Nothing changed: the line still has its one receipt, which the reviewer still opens.
    expect((await h.db.query(`select attachment_id from expense_receipt where line_id = $1`, [lineId])).rows).toHaveLength(1);
    expect((await receipt(manager, lineId)).statusCode).toBe(200);
  });

  it('FR-074: a draft\'s receipt links still change, but cannot be moved onto a submitted line', async () => {
    const employee = await claimant();
    const submittedClaim = await draft(employee, [await line(employee, 'OTHER', '31')], 'Submitted beside a draft (synthetic)');
    await submit(employee, submittedClaim);
    const submittedLine = await firstLineOf(employee, submittedClaim);
    const draftClaim = await draft(employee, [await line(employee, 'OTHER', '32')], 'Still a draft (synthetic)');
    const draftLink = await receiptLinkOf(await firstLineOf(employee, draftClaim));
    await refusedAsFrozen(h.db.query(`update expense_receipt set line_id = $2 where id = $1`, [draftLink, submittedLine]));
    await h.db.query(`update expense_receipt set attachment_id = $2 where id = $1`, [draftLink, await upload(employee)]);
    await h.db.query(`delete from expense_receipt where id = $1`, [draftLink]);
    expect((await view(employee, draftClaim)).lines[0].receiptPresent).toBe(false);
  });

  it('FR-074: once a returned claim is corrected, the reviewed revision\'s links stay frozen and the new draft\'s stay editable', async () => {
    const employee = await claimant();
    const claimId = await draft(employee, [await line(employee, 'OTHER', '33')], 'Returned for a receipt (synthetic)');
    await submit(employee, claimId);
    const reviewedLine = await firstLineOf(employee, claimId);
    expect((await decide(manager, claimId, { decision: 'RETURN', reason: 'Clearer receipt please (synthetic)' })).state).toBe('RETURNED');
    await revise(employee, claimId, 'Corrected with a clearer receipt (synthetic)', [await line(employee, 'OTHER', '33')]);
    // Editing the open revision 2 again replaces its receipt links through the API, as before.
    await revise(employee, claimId, 'Corrected twice (synthetic)', [await line(employee, 'OTHER', '33')]);
    const draftLink = await receiptLinkOf(await firstLineOf(employee, claimId));
    await h.db.query(`update expense_receipt set attachment_id = $2 where id = $1`, [draftLink, await upload(employee)]);
    await refusedAsFrozen(h.db.query(`delete from expense_receipt where id = $1`, [await receiptLinkOf(reviewedLine)]));
    await submit(employee, claimId);
    await refusedAsFrozen(h.db.query(`delete from expense_receipt where id = $1`, [draftLink]));
  });
});

describe('an unassigned reviewer with the same role, duties and scope (FR-072 "Unassigned reviewers are denied"; DF02)', () => {
  it('FR-072: the second reviewer on the list cannot read the claim, its lines or receipts, or decide it; the assigned one can', async () => {
    const employee = await claimant();
    const claimId = await draft(employee, [await line(employee, 'OTHER', '40'), await line(employee, 'TRAVEL', '60')], 'Assigned review only (synthetic)');
    await submit(employee, claimId);
    const employeeId = (await view(employee, claimId)).employeeId as string;
    const claimsListedFor = async (a: TestActor) => ((await h.call(a, 'GET', `/v1/employees/${employeeId}/expense-claims`)).json().items as { id: string }[]).map((c) => c.id);
    // At the manager step neither reviewer has a task on the claim, so neither reads it.
    for (const reviewer of [firstReviewer, secondReviewer]) expect((await h.call(reviewer, 'GET', `/v1/expense/claims/${claimId}`)).statusCode).toBe(404);
    expect((await decide(manager, claimId, { decision: 'APPROVE' })).state).toBe('FINANCE_PENDING');

    // The financial step goes to the first reviewer on the list: the positive control for every refusal below.
    const assignedTask = (await taskOf(firstReviewer, claimId))!;
    expect(assignedTask).toBeDefined();
    const lines = (await view(firstReviewer, claimId)).lines as { id: string; claimedAmount: string }[];
    expect(lines).toHaveLength(2);
    expect((await receipt(firstReviewer, lines[0]!.id)).statusCode).toBe(200);
    expect(await claimsListedFor(firstReviewer)).toContain(claimId);

    // The second reviewer: same role, duties and company scope, on the same list, but not assigned.
    expect(await taskOf(secondReviewer, claimId)).toBeUndefined();
    expect((await h.call(secondReviewer, 'GET', `/v1/expense/claims/${claimId}`)).statusCode).toBe(404);
    expect((await history(secondReviewer, claimId)).statusCode).toBe(404);
    expect(await claimsListedFor(secondReviewer)).not.toContain(claimId);
    for (const l of lines) {
      const refused = await receipt(secondReviewer, l.id);
      expect(refused.statusCode).toBe(404);
      expect(refused.body).not.toContain('synthetic history receipt');
    }
    const denials = await h.db.query<{ reason: string }>(
      `select after_values->>'reason' as reason from audit_event where company_id = $1 and resource_code = 'expense_receipt' and action = 'ACCESS_DENIED' and actor_user_id = $2`,
      [A.id, secondReviewer.user],
    );
    expect(denials.rows.map((d) => d.reason)).toEqual(['NOT_ASSIGNED', 'NOT_ASSIGNED']);
    const decision = await h.call(secondReviewer, 'POST', `/v1/expense/tasks/${assignedTask}/decision`, {
      decision: 'APPROVE',
      idempotencyKey: uniq('history-key-'),
      lines: lines.map((l) => ({ lineId: l.id, allowedAmount: l.claimedAmount })),
    });
    expect(decision.statusCode).toBe(404);
    expect(decision.body).not.toContain(lines[0]!.id);
    // Nothing was decided: the claim waits for its assigned reviewer, who still decides it.
    expect((await view(firstReviewer, claimId)).state).toBe('FINANCE_PENDING');
    expect((await h.one<{ n: number }>(`select count(*)::int as n from expense_line_decision d join expense_line l on l.id = d.line_id where l.id = any($1::uuid[])`, [lines.map((l) => l.id)])).n).toBe(0);
    expect((await decide(firstReviewer, claimId, { decision: 'APPROVE', lines: lines.map((l) => ({ lineId: l.id, allowedAmount: l.claimedAmount })) })).state).toBe('APPROVED');
  });
});
