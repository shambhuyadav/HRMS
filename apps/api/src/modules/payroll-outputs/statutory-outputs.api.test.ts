// The statutory outputs list in each output's real state over HTTP (FR-039; gap fixes of 29 Nov 2026, decided under owner delegation,
// 6 Nov 2026, docs/03 I-97 item 1): Form 16 Part B and Form 24Q are working data while the INCOME_TAX pack is active, the EDOC export
// of issued payslips needs no pack, and the NPS export stays not configured. The pack is the synthetic test company's seeded draft,
// validated by one person and activated by another as statutory/tds.api.test.ts does; nothing outside this test's company is changed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import { ok } from '../payroll/payroll.fixtures.js';
import { isModuleActive } from '../registry.js';

interface Output {
  code: string;
  sourceLabel: string;
  status: string;
  format?: string;
  reason: string;
  needs: string[];
}

const RULE_PACK_NEEDED = 'activated statutory rule pack (rates and applicability)';
const FORM_16_NEEDS = 'Part A from TRACES (the employer TAN, the challans and the certificate number) and the owner-supplied certificate template';
const FORM_24Q_NEEDS = 'the TAN, deductee PANs, challan details and the owner-supplied template for the return';

describe.runIf(isModuleActive('payroll-outputs'))('statutory outputs in their real state (FR-039, I-97 item 1)', () => {
  let h: Harness;
  let A: Company;
  let operator: TestActor;
  let validator: TestActor;
  let activator: TestActor;

  const outputs = async () => new Map((await ok<{ items: Output[] }>(await h.call(operator, 'GET', '/v1/payroll-outputs/statutory-outputs'))).items.map((i) => [i.code, i]));
  const output = (code: string) => h.call(operator, 'GET', `/v1/payroll-outputs/statutory-outputs/${code}`);

  beforeAll(async () => {
    h = await startHarness();
    A = await h.makeCompany();
    operator = await h.actor(A, 'PAYROLL_OPERATOR');
    validator = await h.actor(A, 'HR_ADMINISTRATOR');
    activator = await h.actor(A, 'HR_ADMINISTRATOR');
  }, 300_000);

  afterAll(async () => {
    await h?.stop();
  });

  it('FR-039: without an active income tax pack Form 16 and Form 24Q are not configured, the EDOC export needs no pack, NPS is not configured', async () => {
    const items = await outputs();
    expect(items.get('FORM_16')).toMatchObject({ sourceLabel: 'Form 16 / Form 130', status: 'NOT_CONFIGURED', reason: 'RULE_PACK_NOT_ACTIVE', needs: [RULE_PACK_NEEDED, FORM_16_NEEDS] });
    expect(items.get('FORM_24Q')).toMatchObject({ sourceLabel: 'Form 24Q / Form 138', status: 'NOT_CONFIGURED', reason: 'RULE_PACK_NOT_ACTIVE', needs: [RULE_PACK_NEEDED, FORM_24Q_NEEDS] });
    expect(items.get('EDOC_EXPORT')).toEqual({ code: 'EDOC_EXPORT', sourceLabel: 'EDOC export', status: 'AVAILABLE', format: 'PAYSLIP_ARCHIVE', reason: 'PAYSLIP_ARCHIVE', needs: [] });
    expect(items.get('NPS_EXPORT')).toMatchObject({ status: 'NOT_CONFIGURED', reason: 'RULE_PACK_AND_TEMPLATE_NOT_CONFIGURED' });
    // One output: an available one says where it is read; one that is not configured is refused with its reason.
    expect(await ok(await output('EDOC_EXPORT'))).toMatchObject({ status: 'AVAILABLE', path: '/v1/payroll-extras/edoc-exports' });
    const refused = await output('FORM_24Q');
    expect([refused.statusCode, refused.json().error, refused.json().details]).toEqual([409, 'NOT_CONFIGURED', { code: 'RULE_PACK_NOT_ACTIVE', output: 'FORM_24Q' }]);
  });

  it('FR-039: with the income tax pack active, Form 16 Part B and Form 24Q are working data, each with where it is read and what the certificate or return still needs', async () => {
    const pack = (await h.one<{ id: string }>(`select id from statutory_rule_pack where company_id = $1 and code = 'INCOME_TAX' and revision = 1`, [A.id])).id;
    await h.db.query(`update statutory_rule_pack set state = 'VALIDATED', validated_by = $2, validated_at = now(), source_reference = 'Synthetic source', validation_reference = 'Synthetic check' where id = $1`, [
      pack,
      validator.user,
    ]);
    await h.db.query(`update statutory_rule_pack set state = 'ACTIVE', activated_by = $2, activated_at = now() where id = $1`, [pack, activator.user]);

    const items = await outputs();
    expect(items.get('FORM_16')).toEqual({ code: 'FORM_16', sourceLabel: 'Form 16 / Form 130', status: 'AVAILABLE', format: 'WORKING_DATA', reason: 'WORKING_DATA', needs: [FORM_16_NEEDS] });
    expect(items.get('FORM_24Q')).toEqual({ code: 'FORM_24Q', sourceLabel: 'Form 24Q / Form 138', status: 'AVAILABLE', format: 'WORKING_DATA', reason: 'WORKING_DATA', needs: [FORM_24Q_NEEDS] });
    expect(await ok(await output('FORM_16'))).toMatchObject({ path: '/v1/payroll/form16/part-b?employeeId={employeeId}&fiscalYear={fiscalYear}' });
    expect(await ok(await output('FORM_24Q'))).toMatchObject({ path: '/v1/payroll-outputs/tds-register?fiscalYear={fiscalYear}&quarter={quarter}' });
    // The income tax pack makes no run register available, and the NPS export still has nothing built.
    expect(items.get('PF_REGISTER')!.status).toBe('NOT_CONFIGURED');
    expect(items.get('NPS_EXPORT')!.status).toBe('NOT_CONFIGURED');
  });
});
