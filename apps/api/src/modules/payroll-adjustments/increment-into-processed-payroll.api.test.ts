// FR-092 "Retroactive application into locked payroll follows controlled reopen/arrears workflow, not silent overwrite"; BR-041
// "Locked payroll requires controlled reopen/arrears rules"; DF15 "Existing locked payroll is preserved; retroactive difference creates
// an approved arrears case, rather than reopening/overwriting it by default". Taken through the real routes only: March is calculated,
// approved and processed; then an off-cycle increment effective on 16 March is prepared by one administrator and approved by another.
// The processed run must stay exactly as it was, the salary history must gain one new revision, and the difference must reach the
// arrears register, where a case raised from it is calculated and approved. payroll-adjustments.api.test.ts covers the arrears rules
// themselves with a revision written straight into the database. Synthetic employees and amounts only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import type { PermissionKey } from '../access/baseline.js';
import {
  APPROVE,
  calculate,
  calendar,
  CONFIG,
  createRun,
  getRun,
  grants,
  head,
  key,
  months,
  ok,
  person,
  PREPARE,
  PROCESS,
  processRun,
  record,
  REVIEW,
  reviewers,
  SALARY,
  salary,
  submitAndApprove,
  valuationPolicy,
} from '../payroll/payroll.fixtures.js';

/** DF15: both administrators hold the increment financial grants, so only the routing keeps the preparer from approving. */
const INCREMENT_FINANCE: PermissionKey[] = ['salary.read.salary', 'increment.read.salary', 'increment.propose.salary', 'increment.approve.salary'];
const SALARY_HISTORY_READER: PermissionKey[] = ['salary.read.salary', 'salary.history_read.salary', 'increment.history_read.salary'];
const ARREARS_MAKER: PermissionKey[] = ['payroll_arrears.read.amount', 'payroll_arrears.propose.amount'];
const ARREARS_DECIDER: PermissionKey[] = ['payroll_arrears.read.amount', 'payroll_arrears.decide.amount'];

const BASIC = 'INC_BASIC';
const JOINED = '2026-01-05';
const PROCESSED_MONTH = '2026-03';
const INCREMENT_DATE = '2026-03-16';
const OLD_MONTHLY = '30000';
const NEW_MONTHLY = '36000';

interface SalaryRevision {
  id: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  monthlyGross: string;
}

describe('FR-092, BR-041: increment approval and the payroll boundary', () => {
  let h: Harness;
  let A: Company;
  let hr: TestActor;
  let configurer: TestActor;
  let activator: TestActor;
  let payrollPreparer: TestActor;
  let runReviewer: TestActor;
  let runApprover: TestActor;
  let processor: TestActor;
  let incrementPreparer: TestActor;
  let incrementApprover: TestActor;
  let salaryReader: TestActor;
  let arrearsMaker: TestActor;
  let arrearsDecider: TestActor;
  let periods: Record<string, string>;

  /**
   * One text of everything the processed run holds: the run, its records, their salary segments and their lines. Any change to
   * any of them changes it.
   */
  const processedRunFingerprint = async (runId: string) =>
    (
      await h.one<{ fingerprint: string }>(
        `select md5(string_agg(x, '|' order by x)) as fingerprint from (
           select r::text as x from payroll_run r where r.company_id = $1 and r.id = $2
           union all select rec::text from payroll_record rec where rec.company_id = $1 and rec.run_id = $2
           union all select s::text from payroll_record_segment s join payroll_record rec on rec.company_id = s.company_id and rec.id = s.record_id where rec.company_id = $1 and rec.run_id = $2
           union all select l::text from payroll_line l join payroll_record rec on rec.company_id = l.company_id and rec.id = l.record_id where rec.company_id = $1 and rec.run_id = $2
         ) parts`,
        [A.id, runId],
      )
    ).fingerprint;

  /** What the processed run shows through its own routes: its state and revision, and the employee's amounts, lines and segments. */
  const processedRunView = async (runId: string, employeeId: string) => {
    const run = await getRun(h, processor, runId);
    const employeeRecord = await record(h, processor, runId, employeeId);
    return {
      state: run.state,
      revision: run.revision,
      totals: run.totals,
      earnings: employeeRecord.earnings,
      net: employeeRecord.net,
      lines: employeeRecord.lines,
      segments: employeeRecord.segments,
    };
  };

  const salaryRevisions = async (employeeId: string) => {
    const history = await ok<{ historyIncluded: boolean; items: SalaryRevision[] }>(await h.call(salaryReader, 'GET', `/v1/employees/${employeeId}/salary`));
    expect(history.historyIncluded).toBe(true);
    return history.items;
  };

  const openIncrementTask = async (a: TestActor, employeeId: string) =>
    ((await ok<{ items: { taskId: string; ownerEmployeeId: string }[] }>(await h.call(a, 'GET', '/v1/increment-cases/tasks/mine'))).items).find((task) => task.ownerEmployeeId === employeeId);

  const arrearsCandidates = async (employeeId: string) =>
    (await ok<{ items: { sourceRevisionId: string; originRecordId: string; originRunId: string; periodCode: string; currencyCode: string }[] }>(await h.call(arrearsMaker, 'GET', `/v1/payroll/arrears-cases/candidates?employeeId=${employeeId}`))).items;

  /** An employee alone in a new department, on 30,000 a month of one fixed basic component from 5 January, with March processed. */
  const employeeWithProcessedMarch = async () => {
    const departmentId = (await h.one<{ id: string }>(`insert into department (company_id, code, name, active) values ($1, 'D' || upper(substr(md5(random()::text), 1, 8)), 'Synthetic', true) returning id`, [A.id])).id;
    const employeeId = await person(h, A, hr, { departmentId, joiningDate: JOINED });
    const originalArrangementId = await salary(h, payrollPreparer, employeeId, { effectiveFrom: JOINED, monthlyGross: OLD_MONTHLY, components: [{ code: BASIC, amount: OLD_MONTHLY }] });
    const run = await createRun(h, payrollPreparer, periods[PROCESSED_MONTH]!, { departmentIds: [departmentId] });
    await calculate(h, payrollPreparer, run.id);
    await submitAndApprove(h, { preparer: payrollPreparer, reviewer: runReviewer, approver: runApprover }, run.id);
    await processRun(h, processor, run.id);
    const recordId = (await record(h, processor, run.id, employeeId)).id;
    return { employeeId, originalArrangementId, runId: run.id, recordId };
  };

  beforeAll(async () => {
    h = await startHarness();
    A = await h.makeCompany();
    hr = await h.actor(A, 'HR_ADMINISTRATOR');
    configurer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: CONFIG });
    activator = await h.actor(A, 'HR_ADMINISTRATOR', { extra: CONFIG });
    payrollPreparer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: grants(PREPARE, SALARY) });
    runReviewer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: REVIEW });
    runApprover = await h.actor(A, 'HR_ADMINISTRATOR', { extra: APPROVE });
    processor = await h.actor(A, 'HR_ADMINISTRATOR', { extra: PROCESS });
    incrementPreparer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: INCREMENT_FINANCE });
    incrementApprover = await h.actor(A, 'HR_ADMINISTRATOR', { extra: INCREMENT_FINANCE });
    salaryReader = await h.actor(A, 'HR_ADMINISTRATOR', { extra: SALARY_HISTORY_READER });
    arrearsMaker = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ARREARS_MAKER });
    arrearsDecider = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ARREARS_DECIDER });
    await reviewers(h, hr, 'payroll_run', [runReviewer]);
    await reviewers(h, hr, 'payroll_run_approval', [runApprover]);
    // The preparer is on the increment reviewer list too: the routing alone must keep them from deciding their own proposal.
    await reviewers(h, hr, 'increment_case', [incrementPreparer, incrementApprover]);
    await reviewers(h, hr, 'payroll_arrears_case', [arrearsDecider]);
    await head(h, configurer, activator, { code: BASIC, headType: 'EARNING', basis: 'FIXED', sequence: 1 });
    // I-79: an arrears case is approved under an active valuation policy.
    await valuationPolicy(h, configurer, activator, { prefix: 'INCARR' });
    periods = (await calendar(h, configurer, activator, months(2026))).periods;
  }, 300_000);

  afterAll(async () => {
    await h?.stop();
  });

  it('FR-092, BR-041: an approved increment dated inside processed payroll becomes an arrears case and leaves the run unchanged', async () => {
    const march = await employeeWithProcessedMarch();
    expect((await getRun(h, processor, march.runId)).state).toBe('PROCESSED_LOCKED');
    const fingerprintBefore = await processedRunFingerprint(march.runId);
    const viewBefore = await processedRunView(march.runId, march.employeeId);
    expect(viewBefore.lines.map((line) => [line.componentCode, line.amount])).toEqual([[BASIC, '30000.0000']]);

    // Prepared by one administrator, routed to and approved by another (BR-041: preparer and final approver differ).
    const proposed = await h.call(incrementPreparer, 'POST', '/v1/increment-cases/off-cycle', {
      employeeId: march.employeeId,
      effectiveDate: INCREMENT_DATE,
      proposedAmount: NEW_MONTHLY,
      proposedCounterpart: '432000',
      components: [{ componentCode: BASIC, amount: NEW_MONTHLY, basis: 'MONTHLY' }],
      reason: 'Off-cycle increment from mid-March (synthetic)',
    });
    expect(proposed.statusCode, proposed.body).toBe(201);
    expect(await openIncrementTask(incrementPreparer, march.employeeId)).toBeUndefined();
    const task = await openIncrementTask(incrementApprover, march.employeeId);
    expect(task, 'the approver holds the increment task').toBeDefined();
    const decided = await h.call(incrementApprover, 'POST', `/v1/increment-cases/tasks/${task!.taskId}/decision`, { decision: 'APPROVE', reason: 'Independent approval (synthetic)', idempotencyKey: key('increment-') });
    expect(decided.statusCode, decided.body).toBe(200);
    expect(decided.json()).toMatchObject({ state: 'APPLIED', changePercent: '20.00', componentsApplied: 1 });

    // The processed run is exactly as it was: nothing reopened, recalculated or overwritten, and no second revision of March.
    expect(await processedRunFingerprint(march.runId)).toBe(fingerprintBefore);
    expect(await processedRunView(march.runId, march.employeeId)).toEqual(viewBefore);
    const segmentArrangements = await h.db.query<{ salary_arrangement_id: string }>(`select salary_arrangement_id from payroll_record_segment where company_id = $1 and record_id = $2`, [A.id, march.recordId]);
    expect(segmentArrangements.rows.map((segment) => segment.salary_arrangement_id)).toEqual([march.originalArrangementId]);
    const marchRuns = await h.one<{ count: number }>(`select count(*)::int as count from payroll_run where company_id = $1 and period_id = $2`, [A.id, periods[PROCESSED_MONTH]]);
    expect(marchRuns.count).toBe(1);
    expect(await ok<{ identical: boolean }>(await h.call(processor, 'POST', `/v1/payroll/runs/${march.runId}/verify`))).toMatchObject({ identical: true, lineDifferences: 0, totalDifferences: 0 });

    // One new salary revision from the effective date; the original keeps its amount and only has its period closed there.
    const revisions = await salaryRevisions(march.employeeId);
    expect(revisions.map((revision) => [revision.id === march.originalArrangementId, revision.monthlyGross, revision.effectiveFrom, revision.effectiveTo])).toEqual([
      [true, '30000.0000', JOINED, INCREMENT_DATE],
      [false, '36000.0000', INCREMENT_DATE, null],
    ]);
    const newArrangementId = revisions[1]!.id;
    const history = await ok<{ items: { effectiveDate: string; beforeAmount: string; afterAmount: string }[] }>(await h.call(salaryReader, 'GET', `/v1/employees/${march.employeeId}/increment-history`));
    expect(history.items).toEqual([expect.objectContaining({ effectiveDate: INCREMENT_DATE, beforeAmount: '30000.0000', afterAmount: '36000.0000' })]);

    // The retroactive difference reaches the arrears register as a candidate for the processed March record.
    expect(await arrearsCandidates(march.employeeId)).toEqual([
      expect.objectContaining({ sourceRevisionId: newArrangementId, originRecordId: march.recordId, originRunId: march.runId, periodCode: PROCESSED_MONTH, currencyCode: 'INR' }),
    ]);

    // Raised as a case, it is calculated as the month is paid (DF05): 6,000 more a month for 16 of March's 31 days = 3,096.77.
    const raised = await h.call(arrearsMaker, 'POST', '/v1/payroll/arrears-cases', {
      sourceRevisionId: newArrangementId,
      originRecordId: march.recordId,
      reason: 'Increment approved after March was processed (synthetic)',
      idempotencyKey: key('arrears-'),
    });
    expect(raised.statusCode, raised.body).toBe(201);
    const arrearsCase = raised.json() as { id: string; state: string; periodCode: string; lines: { componentCode: string; amount: string }[] };
    expect(arrearsCase).toMatchObject({ state: 'SUBMITTED', periodCode: PROCESSED_MONTH, lines: [{ componentCode: BASIC, amount: '3096.7700' }] });
    expect(await arrearsCandidates(march.employeeId)).toEqual([]);

    // DF15: the difference ends as an approved arrears case, decided by someone else; March is still untouched.
    const arrearsTask = ((await ok<{ items: { taskId: string; case: { id: string } }[] }>(await h.call(arrearsDecider, 'GET', '/v1/payroll/arrears-cases/tasks/mine'))).items).find((pending) => pending.case.id === arrearsCase.id);
    expect(arrearsTask, 'the decider holds the arrears task').toBeDefined();
    const approved = await h.call(arrearsDecider, 'POST', `/v1/payroll/arrears-tasks/${arrearsTask!.taskId}/decision`, { decision: 'APPROVE', idempotencyKey: key('arrears-') });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toMatchObject({ state: 'APPROVED' });
    expect(await processedRunFingerprint(march.runId)).toBe(fingerprintBefore);
    expect(await processedRunView(march.runId, march.employeeId)).toEqual(viewBefore);
  }, 180_000);
});
