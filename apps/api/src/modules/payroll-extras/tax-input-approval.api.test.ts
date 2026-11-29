// FR-031 approval of uploaded perquisites and past salary (I-93, decided under owner delegation, 6 Nov 2026; migration 0325; CL-084,
// CL-085, CL-119): a committed batch waits for one decision by an independent approver, never its uploader (maker-checker), never anyone
// linked to an employee in it (C4), only someone whose row scope covers all of it (BR-026); a rejection says why; the decision is audited
// and recorded once, and the database refuses what the API refuses. Per key only the latest APPROVED revision is in tax. How the approved
// values change the TDS is statutory/tax-inputs-tds.api.test.ts. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import type { PermissionKey } from '../access/baseline.js';
import { isModuleActive } from '../registry.js';

const READ: PermissionKey = 'payroll_tax_input.read.amount';
const IMPORT: PermissionKey = 'payroll_tax_input.import.amount';
const APPROVE: PermissionKey = 'payroll_tax_input.approve.amount';
const PERQ = '/v1/payroll-extras/perquisite-imports';
const PAST = '/v1/payroll-extras/past-salary-imports';
const BATCHES = '/v1/payroll-extras/tax-input-batches';
const VIEW = '/v1/payroll-extras/tax-inputs?fiscalYear=2026-27';
const PERQ_HEADER = 'employeeCode,month,perquisiteType,value';
const PAST_HEADER = 'employeeCode,financialYear,source,fromMonth,toMonth,taxableSalary,tdsDeducted';
const file = (header: string, ...rows: string[]) => `${header}\r\n${rows.join('\r\n')}\r\n`;

type Item = { employeeId: string; perquisites: Record<string, unknown>[]; pastSalary: Record<string, unknown>[] };

describe.runIf(isModuleActive('payroll-extras'))('approval of uploaded tax inputs (FR-031, I-93)', () => {
  let h: Harness;
  let A: Company;
  let hr: TestActor;
  let uploader: TestActor;
  let approver: TestActor;
  let early: { id: string; code: string };
  let finance: { id: string; code: string };

  const person = async (over: Record<string, unknown>) => {
    const e = (await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A, over))).json();
    await h.setStatus(A, e.id, 'ACTIVE_CONFIRMED');
    return { id: e.id as string, code: e.employeeCode as string };
  };
  /** Uploads and commits a file; the committed batch's id. */
  const committed = async (a: TestActor, path: string, text: string) => {
    const job = (await h.call(a, 'POST', path, { fileName: 'inputs.csv', contentBase64: Buffer.from(text, 'utf8').toString('base64'), idempotencyKey: uniq('tax-input-') })).json();
    expect(job.state, JSON.stringify(job)).toBe('PREVIEWED');
    expect((await h.call(a, 'POST', `${path}/${job.id}/commit`)).json().state).toBe('COMMITTED');
    return job.id as string;
  };
  const decide = (a: TestActor, id: string, body: Record<string, unknown>) => h.call(a, 'POST', `${BATCHES}/${id}/decision`, body);
  const itemOf = async (a: TestActor, employeeId: string) => ((await h.call(a, 'GET', VIEW)).json().items as Item[]).find((i) => i.employeeId === employeeId)!;

  beforeAll(async () => {
    h = await startHarness();
    A = await h.makeCompany();
    hr = await h.actor(A, 'HR_ADMINISTRATOR');
    // The uploader holds the approval right too: what stops them is independence, not a missing grant.
    uploader = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [READ, IMPORT, APPROVE] });
    approver = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [READ, APPROVE] });
    early = await person({ joiningDate: '2026-01-05' });
    finance = await person({ joiningDate: '2026-01-05', departmentId: A.financeDept });
  }, 300_000);

  afterAll(async () => {
    await h?.stop();
  });

  it('FR-031: an uploaded batch waits for an independent approver; its uploader cannot approve it, and the approval is audited once', async () => {
    const id = await committed(uploader, PERQ, file(PERQ_HEADER, `${early.code},2026-05,MOTOR_CAR,1000`));
    expect((await itemOf(approver, early.id)).perquisites).toEqual([expect.objectContaining({ value: '1000.00', revision: 1, approval: 'AWAITING_APPROVAL', inTax: null })]);
    const queue = (await h.call(approver, 'GET', `${BATCHES}?state=AWAITING_APPROVAL`)).json().items as { id: string; yours: boolean; template: string; rowCount: number }[];
    expect(queue.find((b) => b.id === id)).toMatchObject({ template: 'PERQUISITES_V1', rowCount: 1, yours: false });
    expect(((await h.call(uploader, 'GET', BATCHES)).json().items as { id: string; yours: boolean }[]).find((b) => b.id === id)?.yours).toBe(true);
    expect((await h.call(approver, 'GET', `${BATCHES}/${id}`)).json()).toMatchObject({ scopeComplete: true, perquisites: [{ employeeCode: early.code, month: '2026-05', perquisiteType: 'MOTOR_CAR', value: '1000.00' }] });

    // Maker-checker: the uploader is refused by the API, and by the database if the API were bypassed.
    const self = await decide(uploader, id, { decision: 'APPROVE' });
    expect(self.statusCode).toBe(403);
    expect(self.json().error).toBe('NOT_INDEPENDENT');
    await expect(
      h.db.query(`insert into payroll_tax_input_decision (company_id, import_job_id, decision, decided_by, acting_assignment_id) values ($1, $2, 'APPROVED', $3, $4)`, [A.id, id, uploader.user, uploader.assignment]),
    ).rejects.toThrow(/preparer of a tax input batch never decides it/);

    const approved = await decide(approver, id, { decision: 'APPROVE' });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toMatchObject({ id, state: 'APPROVED', decidedBy: approver.user });
    expect((await itemOf(approver, early.id)).perquisites).toEqual([expect.objectContaining({ approval: 'APPROVED', inTax: { revision: 1, value: '1000.00' } })]);
    // Once: a second decision is refused, and the recorded one never changes.
    expect((await decide(approver, id, { decision: 'REJECT', reason: 'Second thoughts' })).json().error).toBe('ALREADY_DECIDED');
    await expect(h.db.query(`update payroll_tax_input_decision set decision = 'REJECTED', reason = 'x' where import_job_id = $1`, [id])).rejects.toThrow();
    const trail = await h.db.query<{ actor_user_id: string }>(`select actor_user_id from audit_event where company_id = $1 and resource_code = 'payroll_tax_input_batch' and record_key = $2 and action = 'APPROVE'`, [A.id, id]);
    expect(trail.rows).toEqual([{ actor_user_id: approver.user }]);
  });

  it('FR-031: a correction waits for its own approval; rejected with its reason, the approved value stays the one in tax', async () => {
    const first = await committed(uploader, PAST, file(PAST_HEADER, `${finance.code},2026-27,BEFORE_GO_LIVE,2026-04,2026-06,90000,4500`));
    await decide(approver, first, { decision: 'APPROVE', reason: 'Matches the old payroll register' });
    const correction = await committed(uploader, PAST, file(PAST_HEADER, `${finance.code},2026-27,BEFORE_GO_LIVE,2026-04,2026-06,95000,4800`));
    expect((await itemOf(approver, finance.id)).pastSalary).toEqual([
      expect.objectContaining({ revision: 2, taxableSalary: '95000.00', approval: 'AWAITING_APPROVAL', inTax: { revision: 1, taxableSalary: '90000.00', tdsDeducted: '4500.00' } }),
    ]);
    // A rejection without a reason is refused, blank or missing.
    for (const body of [{ decision: 'REJECT' }, { decision: 'REJECT', reason: '   ' }]) {
      const res = await decide(approver, correction, body);
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('REASON_REQUIRED');
    }
    expect((await decide(approver, correction, { decision: 'REJECT', reason: 'The register shows 90,000' })).json()).toMatchObject({ state: 'REJECTED', reason: 'The register shows 90,000' });
    expect((await itemOf(approver, finance.id)).pastSalary).toEqual([expect.objectContaining({ revision: 2, approval: 'REJECTED', inTax: { revision: 1, taxableSalary: '90000.00', tdsDeducted: '4500.00' } })]);
    const trail = await h.db.query<{ reason: string | null }>(`select reason from audit_event where company_id = $1 and resource_code = 'payroll_tax_input_batch' and record_key = $2 and action = 'REJECT'`, [A.id, correction]);
    expect(trail.rows).toEqual([{ reason: 'The register shows 90,000' }]);
  });

  it('FR-031 FR-002 BR-026 C4: the approval right, the row scope, and never a batch holding one’s own record', async () => {
    const id = await committed(uploader, PERQ, file(PERQ_HEADER, `${early.code},2026-06,MOTOR_CAR,500`, `${finance.code},2026-06,MOTOR_CAR,700`));
    // Without the approval right: no queue, no detail, no decision.
    const reader = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [READ] });
    expect((await h.call(reader, 'GET', BATCHES)).statusCode).toBe(403);
    expect((await h.call(reader, 'GET', `${BATCHES}/${id}`)).statusCode).toBe(403);
    expect((await decide(reader, id, { decision: 'APPROVE' })).statusCode).toBe(403);
    // A department-filtered approver sees only the rows in scope, and cannot decide a batch that reaches outside it.
    const eng = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [READ, APPROVE], departmentFilter: A.dept });
    expect((await h.call(eng, 'GET', `${BATCHES}/${id}`)).json()).toMatchObject({ scopeComplete: false, perquisites: [{ employeeCode: early.code }] });
    expect((await decide(eng, id, { decision: 'APPROVE' })).json().error).toBe('SCOPE_INCOMPLETE');
    // An approver linked to an employee of the batch never decides it, through the API or directly.
    const linked = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [READ, APPROVE], employeeId: finance.id });
    expect((await decide(linked, id, { decision: 'APPROVE' })).json().error).toBe('SELF_ACTION_NOT_ALLOWED');
    await expect(
      h.db.query(`insert into payroll_tax_input_decision (company_id, import_job_id, decision, decided_by, acting_assignment_id) values ($1, $2, 'APPROVED', $3, $4)`, [A.id, id, linked.user, linked.assignment]),
    ).rejects.toThrow(/holding your own record is decided by someone else/);
    // Nothing was decided by any of them.
    expect((await h.call(approver, 'GET', `${BATCHES}/${id}`)).json().state).toBe('AWAITING_APPROVAL');
    // A batch that was never committed is not a decision's subject.
    const previewed = (await h.call(uploader, 'POST', PERQ, { fileName: 'inputs.csv', contentBase64: Buffer.from(file(PERQ_HEADER, `${early.code},2026-07,MOTOR_CAR,1`)).toString('base64'), idempotencyKey: uniq('tax-input-') })).json();
    expect((await decide(approver, previewed.id, { decision: 'APPROVE' })).statusCode).toBe(404);
  });
});
