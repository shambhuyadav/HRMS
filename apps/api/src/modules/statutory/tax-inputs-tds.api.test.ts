// FR-031 and FR-036 in the TDS projection (I-93, decided under owner delegation, 6 Nov 2026; migration 0325): approved past salary and
// its TDS, and approved perquisites, are part of the year's tax, so the year reconciles; an unapproved value, and a declaration submitted
// but not yet accepted, are not. The INCOME_TAX draft is validated by one person and activated by another in this synthetic test company
// only (the fixture's stand-in, as tds.api.test.ts and previous-employment.api.test.ts do; never a validation against the law in force).
// Worked synthetic examples (new regime, FY 2026-27 draft values):
//   Salary paid here before go-live, April to September, 12,00,000 with 1,46,250 of TDS deducted; a perquisite of 60,000 in October;
//   payroll here from October on 2,00,000 a month. October: 2,00,000 + 5 x 2,00,000 = 12,00,000 here, + 12,00,000 before go-live
//   + 60,000 = 24,60,000; taxable 23,85,000; tax 2,96,250 + cess 11,850 = 3,08,100; less 1,46,250 already deducted, over the 6 months
//   left: 1,61,850 / 6 = 26,975, so the year reconciles: 1,46,250 + 6 x 26,975 = 3,08,100. Unapproved, the year here alone is 12,00,000,
//   taxable 11,25,000, within the rebate: no tax at all.
//   A joiner from 1 October on 2,50,000 declaring 9,00,000 of salary and 50,000 of tax from an earlier employer: 16,250 a month while the
//   declaration is only submitted, 40,417 once it is accepted (previous-employment.api.test.ts works both). An approved upload of the
//   earlier employment, 8,00,000 and 40,000, then replaces the declared figures: November, 5,00,000 + 3 x 2,50,000 + 8,00,000 =
//   23,00,000; taxable 22,25,000; tax 2,56,250 + cess 10,250 = 2,66,500; less 40,417 + 40,000, over 5 months: 37,217.
//   A tax adjustment of +12,000 for the year (0326) on 2,00,000 a month from April: the year's tax 2,92,500 becomes 3,04,500 due, and
//   April's TDS 3,04,500 / 12 = 25,375 instead of 24,375.
//   Form 16 Part B (FR-107, FR-108) for a leaver whose year closes in November: 14,00,000 before go-live with 1,00,000 of TDS, a
//   60,000 perquisite, +8,000 adjusted, and November paid here on 2,00,000 with the last working day on 30 November, so November's TDS
//   recovers all that is left: 16,60,000 for the year, taxable 15,85,000, tax 1,17,750 + cess 4,710 = 1,22,460, due 1,30,460 with the
//   adjustment; November's TDS 30,460. Part B: gross 16,60,000, TDS deducted 1,00,000 + 30,460 = 1,30,460, tax due 1,30,460, balance nil.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import type { PermissionKey } from '../access/baseline.js';
import { isModuleActive } from '../registry.js';
import {
  APPROVE,
  approvedExit,
  calculate,
  calendar,
  CONFIG,
  createRun,
  getRun,
  grants,
  head,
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
} from '../payroll/payroll.fixtures.js';

const TAX_READ: PermissionKey = 'payroll_tax_input.read.amount';
const TAX_IMPORT: PermissionKey = 'payroll_tax_input.import.amount';
const TAX_APPROVE: PermissionKey = 'payroll_tax_input.approve.amount';
const TAX_ADJUST: PermissionKey = 'payroll_tax_input.adjust.amount';
const ADJUSTMENTS = '/v1/payroll-extras/tax-adjustments';
const PERQ_HEADER = 'employeeCode,month,perquisiteType,value';
const PAST_HEADER = 'employeeCode,financialYear,source,fromMonth,toMonth,taxableSalary,tdsDeducted';

describe.runIf(isModuleActive('payroll') && isModuleActive('payroll-extras') && isModuleActive('payroll-outputs') && isModuleActive('tax-declarations'))('approved tax inputs in the TDS projection (FR-031, FR-036; I-93)', () => {
  let h: Harness;
  let A: Company;
  let hr: TestActor;
  let configA: TestActor;
  let configB: TestActor;
  let preparer: TestActor;
  let reviewer: TestActor;
  let approver: TestActor;
  let processor: TestActor;
  let taxReviewer: TestActor;
  let uploader: TestActor;
  let taxApprover: TestActor;
  let periods: Record<string, string>;
  const team = () => ({ preparer, reviewer, approver });

  const department = async () => (await h.one<{ id: string }>(`insert into department (company_id, code, name, active) values ($1, $2, 'Synthetic', true) returning id`, [A.id, uniq('TI')])).id;
  const codeOf = async (id: string) => (await h.one<{ employee_code: string }>(`select employee_code from employee where id = $1`, [id])).employee_code;
  const staff = async (dept: string, monthly: string, joiningDate = '2026-01-05') => {
    const id = await person(h, A, hr, { departmentId: dept, joiningDate });
    await salary(h, preparer, id, { effectiveFrom: joiningDate, monthlyGross: monthly, components: [{ code: 'TI_BASIC', amount: monthly }] });
    return { id, code: await codeOf(id) };
  };
  /** Uploads and commits a file; the committed batch's id. */
  const committed = async (path: string, header: string, row: string) => {
    const job = (await h.call(uploader, 'POST', path, { fileName: 'inputs.csv', contentBase64: Buffer.from(`${header}\r\n${row}\r\n`, 'utf8').toString('base64'), idempotencyKey: uniq('tax-input-') })).json();
    expect(job.state, JSON.stringify(job)).toBe('PREVIEWED');
    expect((await h.call(uploader, 'POST', `${path}/${job.id}/commit`)).json().state).toBe('COMMITTED');
    return job.id as string;
  };
  const pastSalary = (row: string) => committed('/v1/payroll-extras/past-salary-imports', PAST_HEADER, row);
  const perquisite = (row: string) => committed('/v1/payroll-extras/perquisite-imports', PERQ_HEADER, row);
  const approveBatch = async (id: string) => ok(await h.call(taxApprover, 'POST', `/v1/payroll-extras/tax-input-batches/${id}/decision`, { decision: 'APPROVE' }));
  const tds = async (runId: string, employeeId: string) => {
    const r = await record(h, preparer, runId, employeeId);
    return { amount: r.lines.find((l) => l.componentCode === 'TI_TDS')?.amount ?? null, statutory: r.statutory.find((s) => s.componentCode === 'TI_TDS')! };
  };
  const calculated = async (month: string, dept: string) => {
    const run = await createRun(h, preparer, periods[month]!, { departmentIds: [dept] });
    expect((await calculate(h, preparer, run.id)).state).toBe('CALCULATED');
    return run.id;
  };
  /** Approved and sent to processing, which refuses: STATUTORY_CHANGED with the counts given; then returned and calculated again. */
  const refusedThenRecalculated = async (runId: string, records: Record<string, number>) => {
    await submitAndApprove(h, team(), runId);
    const res = await h.call(processor, 'POST', `/v1/payroll/runs/${runId}/process`, { expectedVersion: (await getRun(h, processor, runId)).version });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: 'STATUTORY_CHANGED', details: { records } });
    const next = await ok<{ id: string }>(await h.call(processor, 'POST', `/v1/payroll/runs/${runId}/return`, { reason: 'Tax facts approved after the calculation (synthetic)', expectedVersion: (await getRun(h, processor, runId)).version }), 201);
    expect((await calculate(h, preparer, next.id)).state).toBe('CALCULATED');
    return next.id;
  };
  const acceptDeclaration = async (id: string) => {
    const items = (await h.call(taxReviewer, 'GET', '/v1/tax-declarations/tasks/mine')).json().items as { taskId: string; declaration: { id: string } }[];
    const task = items.find((t) => t.declaration.id === id)!;
    await ok(await h.call(taxReviewer, 'POST', `/v1/tax-declaration-tasks/${task.taskId}/decision`, { decision: 'ACCEPT', idempotencyKey: `tax-${randomUUID()}` }));
  };

  beforeAll(async () => {
    h = await startHarness();
    A = await h.makeCompany();
    hr = await h.actor(A, 'HR_ADMINISTRATOR');
    configA = await h.actor(A, 'HR_ADMINISTRATOR', { extra: CONFIG });
    configB = await h.actor(A, 'HR_ADMINISTRATOR', { extra: CONFIG });
    preparer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: grants(PREPARE, SALARY) });
    reviewer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: REVIEW });
    approver = await h.actor(A, 'HR_ADMINISTRATOR', { extra: APPROVE });
    processor = await h.actor(A, 'HR_ADMINISTRATOR', { extra: PROCESS });
    taxReviewer = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ['tax_declaration.read.tax', 'tax_declaration.review.tax'] });
    uploader = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [TAX_READ, TAX_IMPORT] });
    taxApprover = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [TAX_READ, TAX_APPROVE] });
    await reviewers(h, hr, 'payroll_run', [reviewer]);
    await reviewers(h, hr, 'payroll_run_approval', [approver]);
    await reviewers(h, hr, 'tax_declaration', [taxReviewer]);
    await head(h, configA, configB, { code: 'TI_BASIC', headType: 'EARNING', basis: 'FIXED', sequence: 1 });
    await head(h, configA, configB, { code: 'TI_TDS', headType: 'DEDUCTION', basis: 'RULE_PACK', rulePackCode: 'TDS', base: ['TI_BASIC'], sequence: 20 });
    periods = (await calendar(h, configA, configB, months(2026))).periods;
    // The fixture's stand-in for the authorised check: the seeded INCOME_TAX draft validated by one person and activated by another, and
    // the FY 2026-27 declaration pack activated by someone other than its author, in this synthetic company only.
    const packV = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ['statutory_pack.validate.operational'] });
    const packA = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ['statutory_pack.activate.operational'] });
    const pack = await h.one<{ id: string; version: number }>(`select id, version from statutory_rule_pack where company_id = $1 and code = 'INCOME_TAX' and revision = 1`, [A.id]);
    const v = await ok<{ version: number }>(
      await h.call(packV, 'POST', `/v1/statutory-rule-packs/${pack.id}/validate`, { sourceReference: 'Synthetic source', validationReference: 'Synthetic check, not a validation against the law in force', expectedVersion: pack.version }),
    );
    await ok(await h.call(packA, 'POST', `/v1/statutory-rule-packs/${pack.id}/activate`, { expectedVersion: v.version }));
    const taxPack = await h.one<{ id: string; version: number }>(`select id, version from tax_rule_pack where company_id = $1 and code = 'INCOME_TAX_2026_27'`, [A.id]);
    await ok(await h.call(configB, 'POST', `/v1/payroll/tax-rule-packs/${taxPack.id}/activate`, { expectedVersion: taxPack.version }));
  }, 300_000);

  afterAll(async () => {
    await h?.stop();
  });

  it('FR-031 FR-036: approved past salary, its TDS and a perquisite make the year reconcile (26,975 a month); unapproved they change nothing', async () => {
    const dept = await department();
    const e = await staff(dept, '200000');
    const late = await staff(dept, '50000');
    const past = await pastSalary(`${e.code},2026-27,BEFORE_GO_LIVE,2026-04,2026-09,1200000,146250`);
    const perq = await perquisite(`${e.code},2026-10,MOTOR_CAR,60000`);
    // An upload that will overlap payroll processed after it, approved last.
    const overlapping = await pastSalary(`${late.code},2026-27,BEFORE_GO_LIVE,2026-04,2026-10,350000,0`);

    // Awaiting approval: the year here alone, within the rebate, and nothing of the uploads in the workings.
    const october = await calculated('2026-10', dept);
    const before = await tds(october, e.id);
    expect(before.amount).toBeNull();
    expect(before.statutory).toMatchObject({ status: 'NOT_APPLICABLE', workings: { reason: 'NO_TAX_DUE', projectedAnnualSalary: '1200000.00', taxableIncome: '1125000.00', annualTax: '0.00' } });
    expect(before.statutory.workings).not.toHaveProperty('salaryBeforeGoLive');
    expect(before.statutory.workings).not.toHaveProperty('perquisitesYear');

    // Approved after the calculation: processing refuses (taxInputs), and the new revision counts them.
    await approveBatch(past);
    await approveBatch(perq);
    const revised = await refusedThenRecalculated(october, { taxInputs: 1 });
    const after = await tds(revised, e.id);
    expect(after.amount).toBe('26975.0000');
    expect(after.statutory.workings).toMatchObject({
      projectedAnnualSalary: '1200000.00',
      salaryBeforeGoLive: '1200000.00',
      tdsBeforeGoLive: '146250.00',
      perquisitesYear: '60000.00',
      taxableIncome: '2385000.00',
      annualTax: '308100.00',
      tdsEarlier: '0.00',
      monthsLeft: 6,
    });
    // The year reconciles: what was deducted before go-live plus six months of this TDS is the year's tax.
    expect(146250 + 6 * Number(after.amount)).toBe(Number(after.statutory.workings.annualTax));

    // Processed, October now overlaps the other upload's months before go-live, so that batch is no longer approved (it would count twice).
    await submitAndApprove(h, team(), revised);
    expect(await processRun(h, processor, revised)).toMatchObject({ state: 'PROCESSED_LOCKED' });
    const res = await h.call(taxApprover, 'POST', `/v1/payroll-extras/tax-input-batches/${overlapping}/decision`, { decision: 'APPROVE' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('OVERLAPS_PROCESSED_PAYROLL');
  });

  it('FR-036: a declaration submitted but not yet accepted is left out of the tax base; accepted, it is in it', async () => {
    const dept = await department();
    const joiner = await staff(dept, '250000', '2026-10-01');
    const employee = await h.actor(A, 'EMPLOYEE', { employeeId: joiner.id });
    const d = await ok<{ id: string; version: number }>(
      await h.call(employee, 'POST', '/v1/me/tax-declarations', {
        fiscalPeriodCode: '2026-27',
        regimeCode: 'NEW',
        lines: [
          { categoryCode: 'PREV_EMPLOYER_SALARY', amount: '900000.00' },
          { categoryCode: 'PREV_EMPLOYER_TDS', amount: '50000.00' },
        ],
      }),
      201,
    );
    await ok(await h.call(employee, 'POST', `/v1/me/tax-declarations/${d.id}/submit`, { expectedVersion: d.version }));
    expect((await h.one<{ state: string }>(`select state from tax_declaration where id = $1`, [d.id])).state).toBe('SUBMITTED');

    // Submitted only: the pack's default regime, and neither the earlier salary nor its tax.
    const october = await calculated('2026-10', dept);
    const submitted = await tds(october, joiner.id);
    expect(submitted.amount).toBe('16250.0000');
    expect(submitted.statutory.workings).toMatchObject({ regimeSource: 'DEFAULT', projectedAnnualSalary: '1500000.00', taxableIncome: '1425000.00', annualTax: '97500.00' });
    expect(submitted.statutory.workings).not.toHaveProperty('previousEmployerSalary');

    // Accepted: in the tax base.
    await acceptDeclaration(d.id);
    const revised = await refusedThenRecalculated(october, { taxDeclarations: 1 });
    const accepted = await tds(revised, joiner.id);
    expect(accepted.amount).toBe('40417.0000');
    expect(accepted.statutory.workings).toMatchObject({ regimeSource: 'DECLARATION', previousEmployerSalary: '900000.00', previousEmployerTds: '50000.00', taxableIncome: '2325000.00', annualTax: '292500.00' });
    await submitAndApprove(h, team(), revised);
    await processRun(h, processor, revised);

    // I-93: an approved upload of the earlier employment replaces the declared figures, never adds to them.
    await approveBatch(await pastSalary(`${joiner.code},2026-27,PREVIOUS_EMPLOYER,2026-04,2026-09,800000,40000`));
    const november = await tds(await calculated('2026-11', dept), joiner.id);
    expect(november.amount).toBe('37217.0000');
    expect(november.statutory.workings).toMatchObject({
      previousEmploymentSource: 'PAST_SALARY_UPLOAD',
      previousEmployerSalary: '800000.00',
      previousEmployerTds: '40000.00',
      projectedAnnualSalary: '1500000.00',
      taxableIncome: '2225000.00',
      annualTax: '266500.00',
      tdsEarlier: '40417.00',
      monthsLeft: 5,
    });
  });

  it('FR-036: a tax adjustment has a reason, is decided by someone other than its proposer, and the TDS and the TDS register include it once approved', async () => {
    const dept = await department();
    const f = await staff(dept, '200000');
    // The proposer holds the approval right too: what stops them is independence, not a missing grant.
    const adjuster = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [TAX_READ, TAX_ADJUST, TAX_APPROVE] });
    const propose = (body: Record<string, unknown>) => h.call(adjuster, 'POST', ADJUSTMENTS, { employeeCode: f.code, fiscalYear: '2026-27', ...body });

    // No reason, blank or missing, and no amount of nothing.
    for (const body of [{ amount: '12000' }, { amount: '12000', reason: '   ' }]) {
      const res = await propose(body);
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('REASON_REQUIRED');
    }
    expect((await propose({ amount: '0.00', reason: 'Synthetic' })).json().error).toBe('INVALID_AMOUNT');
    const reason = 'Synthetic: tax on interest income the employee asked to have deducted with salary';
    const adjustment = await ok<{ id: string; state: string; version: number }>(await propose({ amount: '12000', reason }), 201);
    expect(adjustment.state).toBe('PROPOSED');

    // Proposed only, it changes no tax.
    const april = await calculated('2026-04', dept);
    const before = await tds(april, f.id);
    expect(before.amount).toBe('24375.0000');
    expect(before.statutory.workings).not.toHaveProperty('taxAdjustment');

    // Maker-checker: its proposer is refused by the API, and by the database if the API were bypassed.
    const self = await h.call(adjuster, 'POST', `${ADJUSTMENTS}/${adjustment.id}/decision`, { decision: 'APPROVE', expectedVersion: adjustment.version });
    expect(self.statusCode).toBe(403);
    expect(self.json().error).toBe('NOT_INDEPENDENT');
    await expect(
      h.db.query(`update payroll_tax_adjustment set state = 'APPROVED', decided_at = now(), decided_by = proposed_by, decided_assignment_id = proposed_assignment_id, version = version + 1 where id = $1`, [adjustment.id]),
    ).rejects.toMatchObject({ constraint: 'payroll_tax_adjustment_independent' });
    // Approved by someone else: processing of the run calculated before refuses, and the new revision recovers the adjusted tax.
    const approved = await ok<{ state: string; decidedBy: string }>(
      await h.call(taxApprover, 'POST', `${ADJUSTMENTS}/${adjustment.id}/decision`, { decision: 'APPROVE', expectedVersion: adjustment.version }),
    );
    expect(approved).toMatchObject({ state: 'APPROVED', decidedBy: taxApprover.user });
    const revised = await refusedThenRecalculated(april, { taxInputs: 1 });
    const after = await tds(revised, f.id);
    expect(after.amount).toBe('25375.0000');
    expect(after.statutory.workings).toMatchObject({ annualTax: '292500.00', taxAdjustment: '12000.00', annualTaxDue: '304500.00', tdsEarlier: '0.00', monthsLeft: 12 });
    await submitAndApprove(h, team(), revised);
    await processRun(h, processor, revised);

    // The TDS register (Form 24Q working data) holds the TDS deducted with the adjustment's share.
    const reader = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ['payroll_report.read.amount'] });
    const register = await ok<{ items: { employeeId: string; tds: string; months: { month: string; tds: string }[] }[] }>(
      await h.call(reader, 'GET', '/v1/payroll-outputs/tds-register?fiscalYear=2026-27&quarter=1'),
    );
    expect(register.items.find((i) => i.employeeId === f.id)).toMatchObject({ tds: '25375.0000', months: [{ month: '2026-04', tds: '25375.0000' }] });

    // The adjustment register: the amount with its reason, proposer and decider; and the audit trail of both steps.
    const listed = await ok<{ items: Record<string, unknown>[] }>(await h.call(taxApprover, 'GET', `${ADJUSTMENTS}?fiscalYear=2026-27&employeeId=${f.id}`));
    expect(listed.items).toEqual([expect.objectContaining({ id: adjustment.id, amount: '12000.00', reason, state: 'APPROVED', proposedBy: adjuster.user, decidedBy: taxApprover.user, yours: false })]);
    const trail = await h.db.query<{ action: string; actor_user_id: string; reason: string | null }>(
      `select action, actor_user_id, reason from audit_event where company_id = $1 and resource_code = 'payroll_tax_adjustment' and record_key = $2 order by created_at`,
      [A.id, adjustment.id],
    );
    expect(trail.rows).toEqual([
      { action: 'PROPOSE', actor_user_id: adjuster.user, reason },
      { action: 'APPROVE', actor_user_id: taxApprover.user, reason: null },
    ]);

    // A rejection says why, and a rejected adjustment never changes tax.
    const second = await ok<{ id: string; version: number }>(await propose({ amount: '-5000.50', reason: 'Synthetic: relief claimed' }), 201);
    const unreasoned = await h.call(taxApprover, 'POST', `${ADJUSTMENTS}/${second.id}/decision`, { decision: 'REJECT', expectedVersion: second.version });
    expect(unreasoned.json().error).toBe('REASON_REQUIRED');
    expect(await ok(await h.call(taxApprover, 'POST', `${ADJUSTMENTS}/${second.id}/decision`, { decision: 'REJECT', reason: 'No evidence of the relief', expectedVersion: second.version }))).toMatchObject({
      state: 'REJECTED',
      decisionReason: 'No evidence of the relief',
    });
    expect((await tds(await calculated('2026-05', dept), f.id)).statutory.workings).toMatchObject({ taxAdjustment: '12000.00', annualTaxDue: '304500.00', tdsEarlier: '25375.00' });
  });

  it('FR-107 FR-108 FR-036: Form 16 Part B reads the same approved facts as the TDS, so its totals equal the year’s tax and the TDS deducted', async () => {
    const dept = await department();
    const leaver = await staff(dept, '200000');
    const untouched = await staff(dept, '50000');
    const adjuster = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [TAX_READ, TAX_ADJUST] });
    const taxReader = await h.actor(A, 'HR_ADMINISTRATOR', { extra: ['tax_declaration.read.tax'] });
    await approveBatch(await pastSalary(`${leaver.code},2026-27,BEFORE_GO_LIVE,2026-04,2026-10,1400000,100000`));
    await approveBatch(await perquisite(`${leaver.code},2026-11,MOTOR_CAR,60000`));
    const adjustment = await ok<{ id: string; version: number }>(
      await h.call(adjuster, 'POST', ADJUSTMENTS, { employeeCode: leaver.code, fiscalYear: '2026-27', amount: '8000', reason: 'Synthetic: tax on other income the employee declared' }),
      201,
    );
    await ok(await h.call(taxApprover, 'POST', `${ADJUSTMENTS}/${adjustment.id}/decision`, { decision: 'APPROVE', expectedVersion: adjustment.version }));
    // The other employee has an upload awaiting approval only: nothing of theirs is approved.
    await pastSalary(`${untouched.code},2026-27,BEFORE_GO_LIVE,2026-04,2026-10,350000,0`);

    // The last working day closes the year in November, so November's TDS recovers everything still due.
    await approvedExit(h, A, leaver.id, '2026-11-02', '2026-11-30');
    const november = await calculated('2026-11', dept);
    const valued = await tds(november, leaver.id);
    expect(valued.amount).toBe('30460.0000');
    expect(valued.statutory.workings).toMatchObject({
      projectedAnnualSalary: '200000.00',
      salaryBeforeGoLive: '1400000.00',
      tdsBeforeGoLive: '100000.00',
      perquisitesYear: '60000.00',
      taxableIncome: '1585000.00',
      annualTax: '122460.00',
      taxAdjustment: '8000.00',
      annualTaxDue: '130460.00',
      monthsLeft: 1,
    });
    await submitAndApprove(h, team(), november);
    await processRun(h, processor, november);

    type PartB = Record<string, unknown> & { salary: Record<string, unknown>; tax: { total: string } };
    const partB = async (employeeId: string) => ok<PartB>(await h.call(taxReader, 'GET', `/v1/payroll/form16/part-b?employeeId=${employeeId}&fiscalYear=2026-27`));
    const closed = await partB(leaver.id);
    expect(closed).toMatchObject({
      status: 'CALCULATED',
      salary: { processedMonths: 1, grossSalary: '1660000.00', tdsDeducted: '130460.00', beforeGoLive: { taxableSalary: '1400000.00', tdsDeducted: '100000.00' }, perquisites: '60000.00' },
      previousEmployment: null,
      taxableIncome: '1585000.00',
      tax: { total: '122460.00' },
      taxAdjustment: '8000.00',
      taxDue: '130460.00',
      balance: '0.00',
    });
    // One source of truth: Part B's taxable income, tax and tax due are the TDS computation's, and the TDS deducted covers the tax due.
    expect([closed.taxableIncome, closed.tax.total, closed.taxDue]).toEqual([valued.statutory.workings.taxableIncome, valued.statutory.workings.annualTax, valued.statutory.workings.annualTaxDue]);
    expect(closed.salary.tdsDeducted).toBe(closed.taxDue);

    // Nothing approved: Part B has exactly the figures it always had.
    const plain = await partB(untouched.id);
    expect(Object.keys(plain).sort()).toEqual(
      ['balance', 'deductions', 'deductionsAllowed', 'employeeId', 'fiscalYear', 'hraExemption', 'pack', 'partA', 'previousEmployment', 'regime', 'regimeSource', 'salary', 'standardDeduction', 'status', 'tax', 'taxableIncome'].sort(),
    );
    expect(Object.keys(plain.salary).sort()).toEqual(['exemptAllowances', 'finalSettlement', 'grossSalary', 'processedMonths', 'tdsDeducted']);
    expect(plain).toMatchObject({ salary: { grossSalary: '50000.00', tdsDeducted: '0.00' }, previousEmployment: null, balance: '0.00' });
  });
});
