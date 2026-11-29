// FR-092 "Retroactive application into locked payroll follows controlled reopen/arrears workflow, not silent overwrite"; BR-041
// "Locked payroll requires controlled reopen/arrears rules"; DF15 "Existing locked payroll is preserved; retroactive difference creates
// an approved arrears case, rather than reopening/overwriting it by default". Taken through the real routes only: March is calculated,
// approved and processed; then an off-cycle increment effective on 16 March is prepared by one administrator and approved by another.
// The processed run must stay exactly as it was, the salary history must gain one new revision, and the difference must reach the
// arrears register, where a case raised from it is calculated and approved. payroll-adjustments.api.test.ts covers the arrears rules
// themselves with a revision written straight into the database. A correction of an increment (BR-038) that reaches processed
// payroll takes the same way (I-95): its difference is an arrears case. Each day is valued against what was already given for it, so
// a correction or a second increment of the same processed month is never paid twice, and a revision without monthly salary
// components is never valued as zero pay (0336). Synthetic employees and amounts only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import type { PermissionKey } from '../access/baseline.js';
import {
  APPROVE,
  calculate,
  calendar,
  components,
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

  /** An employee alone in a new department, on 30,000 a month of one fixed basic component from 5 January. */
  const newPayee = async () => {
    const departmentId = (await h.one<{ id: string }>(`insert into department (company_id, code, name, active) values ($1, 'D' || upper(substr(md5(random()::text), 1, 8)), 'Synthetic', true) returning id`, [A.id])).id;
    const employeeId = await person(h, A, hr, { departmentId, joiningDate: JOINED });
    const originalArrangementId = await salary(h, payrollPreparer, employeeId, { effectiveFrom: JOINED, monthlyGross: OLD_MONTHLY, components: [{ code: BASIC, amount: OLD_MONTHLY }] });
    return { departmentId, employeeId, originalArrangementId };
  };

  /** March of the employee's department, calculated, approved and processed. */
  const processMarch = async (departmentId: string, employeeId: string) => {
    const run = await createRun(h, payrollPreparer, periods[PROCESSED_MONTH]!, { departmentIds: [departmentId] });
    await calculate(h, payrollPreparer, run.id);
    await submitAndApprove(h, { preparer: payrollPreparer, reviewer: runReviewer, approver: runApprover }, run.id);
    await processRun(h, processor, run.id);
    const recordId = (await record(h, processor, run.id, employeeId)).id;
    return { runId: run.id, recordId };
  };

  /** An employee alone in a new department, on 30,000 a month of one fixed basic component from 5 January, with March processed. */
  const employeeWithProcessedMarch = async () => {
    const payee = await newPayee();
    const march = await processMarch(payee.departmentId, payee.employeeId);
    return { employeeId: payee.employeeId, originalArrangementId: payee.originalArrangementId, ...march };
  };

  const basicOf = (monthly: string) => [{ componentCode: BASIC, amount: monthly, basis: 'MONTHLY' }];
  const annualOf = (monthly: string) => String(Number(monthly) * 12);

  /** The increment task of the employee is decided by the approver, who did not prepare it (DF15), and applies. */
  const approveIncrementTask = async (employeeId: string) => {
    const task = await openIncrementTask(incrementApprover, employeeId);
    expect(task, 'the approver holds the increment task').toBeDefined();
    const decided = await h.call(incrementApprover, 'POST', `/v1/increment-cases/tasks/${task!.taskId}/decision`, { decision: 'APPROVE', reason: 'Independent approval (synthetic)', idempotencyKey: key('increment-') });
    expect(decided.statusCode, decided.body).toBe(200);
    expect(decided.json()).toMatchObject({ state: 'APPLIED' });
  };

  /**
   * An off-cycle increment to `monthly` (from 16 March unless another date is given), prepared and approved by different administrators.
   * It carries its basic component unless `breakdown` is false, when the new arrangement has no salary components yet.
   */
  const approvedIncrement = async (employeeId: string, monthly: string, options: { effectiveDate?: string; breakdown?: boolean } = {}) => {
    const proposed = await h.call(incrementPreparer, 'POST', '/v1/increment-cases/off-cycle', {
      employeeId,
      effectiveDate: options.effectiveDate ?? INCREMENT_DATE,
      proposedAmount: monthly,
      proposedCounterpart: annualOf(monthly),
      ...(options.breakdown === false ? {} : { components: basicOf(monthly) }),
      reason: 'Off-cycle increment inside processed March (synthetic)',
    });
    expect(proposed.statusCode, proposed.body).toBe(201);
    await approveIncrementTask(employeeId);
  };

  /** BR-038: a correction of the employee's latest change to `monthly`, from the same date, proposed and approved by different administrators. */
  const approvedCorrection = async (employeeId: string, monthly: string) => {
    const history = await ok<{ items: { id: string }[] }>(await h.call(salaryReader, 'GET', `/v1/employees/${employeeId}/increment-history`));
    const proposed = await h.call(incrementPreparer, 'POST', `/v1/increment-history/${history.items.at(-1)!.id}/corrections`, {
      effectiveDate: INCREMENT_DATE,
      proposedAmount: monthly,
      proposedCounterpart: annualOf(monthly),
      components: basicOf(monthly),
      reason: 'Increment amount entered wrongly (synthetic)',
    });
    expect(proposed.statusCode, proposed.body).toBe(201);
    await approveIncrementTask(employeeId);
  };

  interface RaisedArrears {
    id: string;
    state: string;
    periodCode: string;
    sourceRevisionId: string;
    coveredFrom: string;
    coveredTo: string;
    followsCaseId: string | null;
    lines: { componentCode: string; amount: string }[];
  }

  const proposeArrears = (sourceRevisionId: string, originRecordId: string) =>
    h.call(arrearsMaker, 'POST', '/v1/payroll/arrears-cases', { sourceRevisionId, originRecordId, reason: 'Salary revision after March was processed (synthetic)', idempotencyKey: key('arrears-') });
  const raiseArrears = async (sourceRevisionId: string, originRecordId: string) => ok<RaisedArrears>(await proposeArrears(sourceRevisionId, originRecordId), 201);

  /** The decider's decision on the arrears case; the decider never raised it. */
  const decideArrears = async (caseId: string, decision: 'APPROVE' | 'RETURN') => {
    const pending = ((await ok<{ items: { taskId: string; case: { id: string } }[] }>(await h.call(arrearsDecider, 'GET', '/v1/payroll/arrears-cases/tasks/mine'))).items).find((t) => t.case.id === caseId);
    expect(pending, 'the decider holds the arrears task').toBeDefined();
    return h.call(arrearsDecider, 'POST', `/v1/payroll/arrears-tasks/${pending!.taskId}/decision`, {
      decision,
      idempotencyKey: key('arrears-'),
      ...(decision === 'RETURN' ? { reason: 'Valued again (synthetic)' } : {}),
    });
  };
  const approveArrears = async (caseId: string) => {
    const approved = await decideArrears(caseId, 'APPROVE');
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toMatchObject({ state: 'APPROVED' });
  };

  /** The employee's arrangement in force from `effectiveFrom`, as the salary history shows it. */
  const revisionFrom = async (employeeId: string, effectiveFrom: string) => (await salaryRevisions(employeeId)).find((r) => r.effectiveFrom === effectiveFrom)!.id;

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

  it('FR-092, BR-038, DF15: a correction lowering an increment that processed March paid is recovered through arrears (3,000 less for 16 of 31 days = -1,548.39); the run is unchanged', async () => {
    const payee = await newPayee();
    // The increment applies before March is processed, so March pays 30,000 to the 15th and 36,000 from the 16th.
    await approvedIncrement(payee.employeeId, NEW_MONTHLY);
    const march = await processMarch(payee.departmentId, payee.employeeId);
    const fingerprintBefore = await processedRunFingerprint(march.runId);
    const viewBefore = await processedRunView(march.runId, payee.employeeId);

    // I-95: correcting it from the same date to 33,000 is no longer refused as PAYROLL_PROCESSED.
    await approvedCorrection(payee.employeeId, '33000');
    expect(await processedRunFingerprint(march.runId)).toBe(fingerprintBefore);
    expect(await processedRunView(march.runId, payee.employeeId)).toEqual(viewBefore);
    expect(await ok<{ identical: boolean }>(await h.call(processor, 'POST', `/v1/payroll/runs/${march.runId}/verify`))).toMatchObject({ identical: true, lineDifferences: 0, totalDifferences: 0 });

    // The chain now runs 30,000 then 33,000 from the 16th; the corrected 36,000 is out of force and offered nowhere.
    const revisions = await salaryRevisions(payee.employeeId);
    expect(revisions.map((revision) => [revision.monthlyGross, revision.effectiveFrom, revision.effectiveTo])).toEqual([
      ['30000.0000', JOINED, INCREMENT_DATE],
      ['33000.0000', INCREMENT_DATE, null],
    ]);
    const correctedArrangementId = revisions[1]!.id;
    expect(await arrearsCandidates(payee.employeeId)).toEqual([expect.objectContaining({ sourceRevisionId: correctedArrangementId, originRecordId: march.recordId, periodCode: PROCESSED_MONTH })]);

    // (33,000 - 36,000) x 16 / 31 = -1,548.387..., rounded half-up to -1,548.39: a recovery, approved under the policy's recovery deduction.
    const recovery = await raiseArrears(correctedArrangementId, march.recordId);
    expect(recovery).toMatchObject({ state: 'SUBMITTED', periodCode: PROCESSED_MONTH, lines: [{ componentCode: BASIC, amount: '-1548.3900' }] });
    await approveArrears(recovery.id);
    expect(await processedRunFingerprint(march.runId)).toBe(fingerprintBefore);
  }, 180_000);

  it('FR-092, BR-038, DF15: a correction of an increment whose arrears were already approved is valued against them: (39,000 - 36,000) x 16/31 = 1,548.39, not 9,000 x 16/31 = 4,645.16', async () => {
    const march = await employeeWithProcessedMarch();
    const fingerprintBefore = await processedRunFingerprint(march.runId);
    // The increment to 36,000 arrives after March was processed: its arrear, 6,000 x 16 / 31 = 3,096.77, is raised and approved.
    await approvedIncrement(march.employeeId, NEW_MONTHLY);
    const incrementArrangementId = (await salaryRevisions(march.employeeId))[1]!.id;
    const first = await raiseArrears(incrementArrangementId, march.recordId);
    expect(first.lines).toEqual([{ componentCode: BASIC, amount: '3096.7700' }]);
    await approveArrears(first.id);

    // Then the increment is corrected to 39,000 from the same date.
    await approvedCorrection(march.employeeId, '39000');
    expect(await processedRunFingerprint(march.runId)).toBe(fingerprintBefore);
    const correctedArrangementId = (await salaryRevisions(march.employeeId))[1]!.id;
    expect(correctedArrangementId).not.toBe(incrementArrangementId);

    // I-95: each day from the 16th was already given at 36,000 by the approved case, so the corrected 39,000 is owed only its own
    // step up: 3,000 x 16 / 31 = 1,548.39. Valued against the processed 30,000 it would be 9,000 x 16 / 31 = 4,645.16, paying twice.
    const rest = await raiseArrears(correctedArrangementId, march.recordId);
    expect(rest).toMatchObject({ state: 'SUBMITTED', periodCode: PROCESSED_MONTH, lines: [{ componentCode: BASIC, amount: '1548.3900' }] });
    await approveArrears(rest.id);
    const register = await ok<{ items: { id: string; state: string; totalEntered: string }[] }>(await h.call(arrearsMaker, 'GET', `/v1/payroll/arrears-cases?employeeId=${march.employeeId}`));
    // Both cases stand: together they give the employee 4,645.16 for March, what the corrected chain owes.
    const registerById = Object.fromEntries(register.items.map((c) => [c.id, [c.state, c.totalEntered]]));
    expect(registerById).toEqual({ [first.id]: ['APPROVED', '3096.7700'], [rest.id]: ['APPROVED', '1548.3900'] });
    expect(await processedRunFingerprint(march.runId)).toBe(fingerprintBefore);
  }, 180_000);

  it('FR-035, FR-092: a second increment inside processed March is valued against the first one\'s approved arrears: (40,000 - 36,000) x 7/31 = 903.23, not (40,000 - 30,000) x 7/31 = 2,258.06', async () => {
    const march = await employeeWithProcessedMarch();
    const fingerprintBefore = await processedRunFingerprint(march.runId);
    // 36,000 from the 16th, approved after March was processed; its case covers the 16th to the 31st: 6,000 x 16 / 31 = 3,096.77.
    await approvedIncrement(march.employeeId, NEW_MONTHLY);
    const first = await raiseArrears(await revisionFrom(march.employeeId, INCREMENT_DATE), march.recordId);
    expect(first).toMatchObject({ coveredFrom: INCREMENT_DATE, coveredTo: '2026-03-31', lines: [{ componentCode: BASIC, amount: '3096.7700' }] });
    await approveArrears(first.id);

    // A further increment to 40,000 from the 25th: the 25th to the 31st were already given at 36,000 by the first case.
    await approvedIncrement(march.employeeId, '40000', { effectiveDate: '2026-03-25' });
    const second = await raiseArrears(await revisionFrom(march.employeeId, '2026-03-25'), march.recordId);
    expect(second).toMatchObject({ coveredFrom: '2026-03-25', coveredTo: '2026-03-31', lines: [{ componentCode: BASIC, amount: '903.2300' }] });
    await approveArrears(second.id);
    // Together 3,096.77 + 903.23 = 4,000.00, each day at the salary in force that day: 6,000 x 9/31 + 10,000 x 7/31 = 1,741.94 + 2,258.06.
    expect(await processedRunFingerprint(march.runId)).toBe(fingerprintBefore);
  }, 180_000);

  it('FR-035, FR-092: a case a later increment shortened is valued again at approval (REVALUATION_REQUIRED); raised again it is 6,000 x 9/31 = 1,741.94, and the later one 10,000 x 7/31 = 2,258.06', async () => {
    const march = await employeeWithProcessedMarch();
    await approvedIncrement(march.employeeId, NEW_MONTHLY);
    const firstRevisionId = await revisionFrom(march.employeeId, INCREMENT_DATE);
    const raisedEarly = await raiseArrears(firstRevisionId, march.recordId);
    expect(raisedEarly.lines).toEqual([{ componentCode: BASIC, amount: '3096.7700' }]);

    // While it waits, an increment from the 25th leaves the first revision only the 16th to the 24th.
    await approvedIncrement(march.employeeId, '40000', { effectiveDate: '2026-03-25' });
    const refused = await decideArrears(raisedEarly.id, 'APPROVE');
    expect([refused.statusCode, refused.json().error]).toEqual([409, 'REVALUATION_REQUIRED']);
    expect(refused.json().details).toMatchObject({ calculated: [{ componentCode: BASIC, amount: '1741.9400' }], coveredFrom: INCREMENT_DATE, coveredTo: '2026-03-24' });
    expect((await decideArrears(raisedEarly.id, 'RETURN')).json()).toMatchObject({ state: 'RETURNED' });

    const again = await raiseArrears(firstRevisionId, march.recordId);
    expect(again).toMatchObject({ followsCaseId: raisedEarly.id, coveredFrom: INCREMENT_DATE, coveredTo: '2026-03-24', lines: [{ componentCode: BASIC, amount: '1741.9400' }] });
    await approveArrears(again.id);
    // No case covers the 25th to the 31st, so the later revision is valued against the processed 30,000 there.
    const later = await raiseArrears(await revisionFrom(march.employeeId, '2026-03-25'), march.recordId);
    expect(later.lines).toEqual([{ componentCode: BASIC, amount: '2258.0600' }]);
    await approveArrears(later.id);
  }, 180_000);

  it('FR-035, BR-038: a revision without monthly salary components is never valued as zero pay (it would read as 30,000 x 16/31 = -15,483.87); once its components are set it is 6,000 x 16/31 = 3,096.77', async () => {
    const march = await employeeWithProcessedMarch();
    // Approved without a breakdown: the new arrangement has no salary components until payroll sets them.
    await approvedIncrement(march.employeeId, NEW_MONTHLY, { breakdown: false });
    const revisionId = await revisionFrom(march.employeeId, INCREMENT_DATE);
    const refused = await proposeArrears(revisionId, march.recordId);
    expect([refused.statusCode, refused.json().error, refused.json().details]).toEqual([409, 'SALARY_COMPONENTS_MISSING', { arrangementIds: [revisionId] }]);
    expect((await h.one<{ n: number }>(`select count(*)::int as n from payroll_arrears_case where company_id = $1 and employee_id = $2`, [A.id, march.employeeId])).n).toBe(0);

    // The database refuses it for any writer (0336).
    const period = await h.one<{ id: string }>(`select period_id as id from payroll_run where company_id = $1 and id = $2`, [A.id, march.runId]);
    await expect(
      h.db.query(
        `insert into payroll_arrears_case (company_id, employee_id, transaction_id, source_arrangement_id, origin_payroll_record_id, origin_run_id, origin_period_id, currency_code, reason, submit_key, state)
         values ($1, $2, gen_random_uuid(), $3, $4, $5, $6, 'INR', 'Synthetic', $7, 'SUBMITTED')`,
        [A.id, march.employeeId, revisionId, march.recordId, march.runId, period.id, key('direct-')],
      ),
    ).rejects.toThrow(/monthly salary components/);

    await components(h, payrollPreparer, revisionId, [{ code: BASIC, amount: NEW_MONTHLY }]);
    const raised = await raiseArrears(revisionId, march.recordId);
    expect(raised.lines).toEqual([{ componentCode: BASIC, amount: '3096.7700' }]);
    await approveArrears(raised.id);
  }, 180_000);
});
