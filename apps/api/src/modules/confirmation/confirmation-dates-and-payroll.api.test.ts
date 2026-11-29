// Two acceptance conditions of the confirmation decision that no other test proves:
//   BR-030 "Actual confirmation cannot precede joining date": the API refuses such a decision and changes nothing, and the
//          database itself refuses a case, an employee record or a confirmation history row dated before joining, so no other
//          write path can store one.
//   FR-081 "payroll eligibility does not change unless separately configured and approved": the same employee is included in
//          payroll, on the same pay basis and with the same result, on probation and after the approved confirmation.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import { calculate, calendar, CANCEL, CONFIG, createRun, getRun, grants, head, months, ok, person, PREPARE, record, SALARY, salary } from '../payroll/payroll.fixtures.js';

let h: Harness;
let A: Company;
let hr: TestActor;
let manager: TestActor;
let managerEmployeeId: string;

const JOINING_DATE = '2026-02-10';
const DAY_BEFORE_JOINING = '2026-02-09';

async function probationer(joiningDate: string): Promise<string> {
  const created = await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A, { joiningDate }));
  expect(created.statusCode, created.body).toBe(201);
  const employeeId = created.json().id as string;
  await h.setStatus(A, employeeId, 'ACTIVE_PROBATION');
  await assignManager(employeeId, joiningDate);
  return employeeId;
}

async function assignManager(employeeId: string, effectiveFrom: string) {
  const assigned = await h.call(hr, 'POST', `/v1/employees/${employeeId}/manager`, { managerEmployeeId, effectiveFrom });
  expect(assigned.statusCode, assigned.body).toBe(200);
}

async function openCase(employeeId: string): Promise<string> {
  const opened = await h.call(hr, 'POST', '/v1/confirmations', { employeeId });
  expect(opened.statusCode, opened.body).toBe(201);
  return opened.json().caseId as string;
}

const caseOf = async (caseId: string) => (await h.call(hr, 'GET', `/v1/confirmations/${caseId}`)).json();
const employeeOf = async (employeeId: string) => (await h.call(hr, 'GET', `/v1/employees/${employeeId}`)).json();

async function recommendConfirmation(caseId: string, effectiveDate: string) {
  const recommended = await h.call(manager, 'POST', `/v1/confirmations/${caseId}/recommendation`, {
    expectedVersion: (await caseOf(caseId)).version,
    recommendation: 'CONFIRM',
    effectiveDate,
    reason: 'Manager review (synthetic)',
  });
  expect(recommended.statusCode, recommended.body).toBe(200);
}

async function pendingDecisionTaskOf(employeeId: string): Promise<string | undefined> {
  const tasks = (await h.call(hr, 'GET', '/v1/confirmations/tasks/mine')).json().items as { taskId: string; ownerEmployeeId: string }[];
  return tasks.find((task) => task.ownerEmployeeId === employeeId)?.taskId;
}

const decide = (taskId: string, decision: 'APPROVE' | 'RETURN') =>
  h.call(hr, 'POST', `/v1/confirmations/tasks/${taskId}/decision`, { decision, reason: 'HR decision (synthetic)', idempotencyKey: uniq('confirmation-key-') });

async function confirmThroughApprovedDecision(employeeId: string, caseId: string, effectiveDate: string) {
  await recommendConfirmation(caseId, effectiveDate);
  const decided = await decide((await pendingDecisionTaskOf(employeeId))!, 'APPROVE');
  expect(decided.statusCode, decided.body).toBe(200);
  expect(decided.json()).toMatchObject({ state: 'CONFIRMED', actualConfirmationDate: effectiveDate });
}

const actionRowsOf = async (caseId: string) => (await h.one<{ n: number }>(`select count(*)::int as n from confirmation_action where confirmation_id = $1`, [caseId])).n;
const decisionRowsOf = async (taskId: string) => (await h.one<{ n: number }>(`select count(*)::int as n from approval_decision where task_id = $1`, [taskId])).n;

/** The name of the one CHECK constraint of `table` whose definition holds `definition`, so a refusal can be traced to it. */
async function checkConstraintNamed(table: string, definition: string): Promise<string> {
  const rows = (
    await h.db.query<{ name: string }>(
      `select conname as name from pg_constraint where conrelid = $1::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%' || $2 || '%'`,
      [table, definition],
    )
  ).rows;
  expect(rows, `${table} check holding "${definition}"`).toHaveLength(1);
  return rows[0]!.name;
}

beforeAll(async () => {
  h = await startHarness();
  A = await h.makeCompany();
  hr = await h.actor(A, 'HR_ADMINISTRATOR');
  await h.db.query(`insert into workflow_fallback_reviewer (company_id, kind, user_id, priority, active) values ($1, 'employee_confirmation', $2, 1, true)`, [A.id, hr.user]);
  const created = await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A));
  expect(created.statusCode, created.body).toBe(201);
  managerEmployeeId = created.json().id as string;
  await h.setStatus(A, managerEmployeeId, 'ACTIVE_CONFIRMED');
  manager = await h.actor(A, 'REPORTING_MANAGER', { employeeId: managerEmployeeId });
});

afterAll(async () => {
  await h?.stop();
});

describe('the actual confirmation date is never before joining (BR-030)', () => {
  it('BR-030: an approved confirmation dated before joining is refused with RULE_VIOLATION and changes nothing; the joining day itself is accepted', async () => {
    const employeeId = await probationer(JOINING_DATE);
    const caseId = await openCase(employeeId);
    // The manager's recommendation only proposes a date; the rule binds the HR decision that would make it the actual date.
    await recommendConfirmation(caseId, DAY_BEFORE_JOINING);
    const caseBefore = await caseOf(caseId);
    expect(caseBefore).toMatchObject({ state: 'REVIEW_PENDING', actualConfirmationDate: null, actions: [] });
    const taskId = (await pendingDecisionTaskOf(employeeId))!;

    const refused = await decide(taskId, 'APPROVE');
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json().error).toBe('RULE_VIOLATION');

    expect(await caseOf(caseId)).toEqual(caseBefore);
    expect(await employeeOf(employeeId)).toMatchObject({ status: 'ACTIVE_PROBATION', confirmationDate: null });
    expect(await actionRowsOf(caseId)).toBe(0);
    expect(await decisionRowsOf(taskId)).toBe(0);
    expect(await pendingDecisionTaskOf(employeeId)).toBe(taskId);

    // "Never before joining" allows the joining day itself, so the boundary sits exactly at joining.
    expect((await decide(taskId, 'RETURN')).json()).toMatchObject({ state: 'OPEN', action: 'RETURNED' });
    await confirmThroughApprovedDecision(employeeId, caseId, JOINING_DATE);
    expect(await employeeOf(employeeId)).toMatchObject({ status: 'ACTIVE_CONFIRMED', confirmationDate: JOINING_DATE });
  });

  it('BR-030: the database refuses a confirmation case or an employee record whose confirmation date is before joining', async () => {
    const employeeId = await probationer(JOINING_DATE);
    const caseId = await openCase(employeeId);
    const caseGuard = await checkConstraintNamed('employee_confirmation', 'actual_confirmation_date >= start_date');
    const employeeGuard = await checkConstraintNamed('employee', 'confirmation_date >= joining_date');
    // Every other column is written as a real confirmation would leave it, so the date is the only thing that can be refused.
    const confirmCaseDirectly = (actualDate: string) =>
      h.db.query(`update employee_confirmation set state = 'CONFIRMED', actual_confirmation_date = $2, last_outcome = 'CONFIRMED' where id = $1`, [caseId, actualDate]);

    await expect(confirmCaseDirectly(DAY_BEFORE_JOINING)).rejects.toMatchObject({ code: '23514', constraint: caseGuard });
    await expect(h.db.query(`update employee set confirmation_date = $2 where id = $1`, [employeeId, DAY_BEFORE_JOINING])).rejects.toMatchObject({
      code: '23514',
      constraint: employeeGuard,
    });

    // The same direct write dated on the joining day passes the guard. It is rolled back: it is not an approved decision.
    await h.db.query('begin');
    try {
      await expect(confirmCaseDirectly(JOINING_DATE)).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await h.db.query('rollback');
    }
    expect(await caseOf(caseId)).toMatchObject({ state: 'OPEN', actualConfirmationDate: null });
    expect(await employeeOf(employeeId)).toMatchObject({ status: 'ACTIVE_PROBATION', confirmationDate: null });
  });

  it('BR-030: the database refuses a confirmation history row (confirmation_action) whose actual date is before joining (0345)', async () => {
    const employeeId = await probationer(JOINING_DATE);
    const caseId = await openCase(employeeId);
    // Confirmed on the joining day itself through the approved decision: the history row the service writes passes the guard.
    await confirmThroughApprovedDecision(employeeId, caseId, JOINING_DATE);
    const confirmed = await h.one<{ approval_decision_id: string; prior_due_date: string; new_due_date: string; actual_confirmation_date: string }>(
      `select approval_decision_id, to_char(prior_due_date, 'YYYY-MM-DD') as prior_due_date, to_char(new_due_date, 'YYYY-MM-DD') as new_due_date,
              to_char(actual_confirmation_date, 'YYYY-MM-DD') as actual_confirmation_date
         from confirmation_action where confirmation_id = $1 and action = 'CONFIRMED'`,
      [caseId],
    );
    expect(confirmed.actual_confirmation_date).toBe(JOINING_DATE);

    // The same CONFIRMED row written directly, outside the service, with only its actual date chosen.
    const recordDirectly = (actualDate: string) =>
      h.db.query(
        `insert into confirmation_action (company_id, confirmation_id, employee_id, approval_decision_id, action, prior_due_date, new_due_date, actual_confirmation_date, reason)
         values ($1, $2, $3, $4, 'CONFIRMED', $5, $6, $7, 'Direct write (synthetic)')`,
        [A.id, caseId, employeeId, confirmed.approval_decision_id, confirmed.prior_due_date, confirmed.new_due_date, actualDate],
      );
    await expect(recordDirectly(DAY_BEFORE_JOINING)).rejects.toMatchObject({ code: '23514', constraint: 'confirmation_action_not_before_joining', table: 'confirmation_action' });
    // Dated on the joining day, the same row gets past the date guard and stops only at "one action per decision" (a unique key, 23505),
    // so the date is all the guard refused.
    await expect(recordDirectly(JOINING_DATE)).rejects.toMatchObject({ code: '23505' });
    expect(await actionRowsOf(caseId)).toBe(1);
  });
});

describe('confirmation leaves payroll eligibility unchanged (FR-081)', () => {
  let preparer: TestActor;
  let canceller: TestActor;
  let payrollDepartment: string;
  let marchPeriod: string;

  /**
   * Whether payroll includes the employee in March, and what it pays them: preview, run, calculation and the record. The run is
   * then cancelled so the same month can be calculated again after the decision, for a like-for-like comparison.
   */
  async function marchPayrollOf(employeeId: string) {
    const preview = await ok<{ members: { employeeId: string }[]; notIncluded: { employeeId: string; reason: string }[] }>(
      await h.call(preparer, 'POST', '/v1/payroll/runs/preview', { periodId: marchPeriod, departmentIds: [payrollDepartment] }),
    );
    const run = await createRun(h, preparer, marchPeriod, { departmentIds: [payrollDepartment] });
    await calculate(h, preparer, run.id);
    const calculated = await record(h, preparer, run.id, employeeId);
    const stored = await h.one<{ status_code: string; eligible_from: Date; eligible_to: Date; eligible_days: number }>(
      `select status_code, eligible_from, eligible_to, eligible_days from payroll_record where run_id = $1 and employee_id = $2`,
      [run.id, employeeId],
    );
    const cancelled = await h.call(canceller, 'POST', `/v1/payroll/runs/${run.id}/cancel`, {
      reason: 'Calculated again after the confirmation decision (synthetic)',
      expectedVersion: (await getRun(h, preparer, run.id)).version,
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    return {
      statusOnPayrollRecord: stored.status_code,
      eligibility: {
        inPreview: preview.members.some((member) => member.employeeId === employeeId),
        notIncludedReason: preview.notIncluded.find((other) => other.employeeId === employeeId)?.reason ?? null,
        calculationStatus: calculated.calculationStatus,
        eligibleFrom: stored.eligible_from,
        eligibleTo: stored.eligible_to,
        eligibleDays: stored.eligible_days,
        exceptionCodes: calculated.exceptions.map((exception) => exception.code).sort(),
      },
      pay: {
        paidUnits: calculated.paidUnits,
        earnings: calculated.earnings,
        gross: calculated.gross,
        deductions: calculated.deductions,
        net: calculated.net,
        lines: calculated.lines.map((line) => ({ componentCode: line.componentCode, headType: line.headType, amount: line.amount })),
        segments: calculated.segments.map((segment) => ({
          segmentStart: segment.segmentStart,
          segmentEnd: segment.segmentEnd,
          calendarDays: segment.calendarDays,
          paidDays: segment.paidDays,
          leaveLopUnits: segment.leaveLopUnits,
          attendanceLopUnits: segment.attendanceLopUnits,
        })),
      },
    };
  }

  const salaryArrangementsOf = async (employeeId: string) =>
    (
      await h.db.query(
        `select id, effective_from, effective_to, monthly_gross, currency_code, superseded_at from salary_arrangement where employee_id = $1 order by effective_from`,
        [employeeId],
      )
    ).rows;

  beforeAll(async () => {
    const configAuthor = await h.actor(A, 'HR_ADMINISTRATOR', { extra: CONFIG });
    const configActivator = await h.actor(A, 'HR_ADMINISTRATOR', { extra: CONFIG });
    preparer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: grants(PREPARE, SALARY) });
    canceller = await h.actor(A, 'HR_ADMINISTRATOR', { extra: CANCEL });
    await head(h, configAuthor, configActivator, { code: 'BASIC', headType: 'EARNING', basis: 'FIXED', sequence: 1 });
    marchPeriod = (await calendar(h, configAuthor, configActivator, months(2026))).periods['2026-03']!;
    // A department of its own keeps the runs to this one employee.
    payrollDepartment = (await h.one<{ id: string }>(`insert into department (company_id, code, name, active) values ($1, 'PAYROLL_FR081', 'PAYROLL_FR081', true) returning id`, [A.id])).id;
  });

  it('FR-081: the same employee is included in payroll on the same pay basis on probation and after the approved confirmation', async () => {
    const employeeId = await person(h, A, hr, { joiningDate: '2026-01-05', departmentId: payrollDepartment, status: 'ACTIVE_PROBATION' });
    await assignManager(employeeId, '2026-01-05');
    await salary(h, preparer, employeeId, { effectiveFrom: '2026-01-05', monthlyGross: '30000', components: [{ code: 'BASIC', amount: '30000' }] });
    const salaryBeforeDecision = await salaryArrangementsOf(employeeId);

    const onProbation = await marchPayrollOf(employeeId);
    expect(onProbation.statusOnPayrollRecord).toBe('ACTIVE_PROBATION');
    expect(onProbation.eligibility).toMatchObject({ inPreview: true, notIncludedReason: null, calculationStatus: 'CALCULATED', eligibleDays: 31 });
    expect(onProbation.pay).toMatchObject({ gross: '30000.0000', net: '30000.0000' });

    // Confirmed in the middle of the same month, the case most likely to split or prorate pay if status fed payroll.
    const caseId = await openCase(employeeId);
    await confirmThroughApprovedDecision(employeeId, caseId, '2026-03-16');
    expect(await employeeOf(employeeId)).toMatchObject({ status: 'ACTIVE_CONFIRMED', confirmationDate: '2026-03-16' });

    const afterConfirmation = await marchPayrollOf(employeeId);
    // The second calculation did read the confirmed status, so equal results are not a stale copy of the first.
    expect(afterConfirmation.statusOnPayrollRecord).toBe('ACTIVE_CONFIRMED');
    expect(afterConfirmation.eligibility).toEqual(onProbation.eligibility);
    expect(afterConfirmation.pay).toEqual(onProbation.pay);
    expect(await salaryArrangementsOf(employeeId)).toEqual(salaryBeforeDecision);
  });
});
