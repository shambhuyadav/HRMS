// FR-069 "The same restricted field remains absent or masked in each output format", followed for one field through every output of
// its record: the claimant's justification of a late medical bill (expense_line.exception_reason). DF02 keeps private reasons and
// medical facts confidential; only the expense reason field group (expense.read.reason) opens it, and only in the claim view
// (expense/service.ts getClaim). The lists and the medical claims report (payroll-extras/medical.ts), as CSV and as XLSX, which
// report/service.ts builds from the same rows, must not carry it. A second reader holding the reason grant reads the value in the
// claim view, so the value is really there to leak, and its absence everywhere else is the restriction, not an empty field.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';
import type { PermissionKey } from '../access/baseline.js';
import { REPORTS } from './catalogue.js';
import { csvTable } from './csv.fixtures.js';
import { processReportQueue } from './service.js';
import { XLSX_MEDIA_TYPE } from './xlsx.js';
import { readZip, sheetRows } from './xlsx.fixtures.js';

const REPORT_CODE = 'MEDICAL_CLAIMS';
/** Found nowhere but inside the restricted value, so finding it in an output can only mean the value leaked. */
const RESTRICTED_MARKER = 'qzmedical71';
const MEDICAL_JUSTIFICATION = `Bill delayed by a synthetic hospital stay ${RESTRICTED_MARKER}`;

/** What the medical claims list and report need (payroll-extras/reports.api.test.ts READER): read, export and the payment read duty. */
const EXPENSE_READER: PermissionKey[] = ['expense.read.operational', 'expense.export.operational', 'payment.read.operational'];
const REASON_GRANT: PermissionKey = 'expense.read.reason';

const daysAgo = (count: number) => {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() - count);
  return day.toISOString().slice(0, 10);
};
/** Forty days back is past the submission window, so the line is flagged and its justification is a real one. */
const LATE_BILL_DATE = daysAgo(40);
const PERIOD = { from: daysAgo(60), to: daysAgo(0) };

/** Every cell of a report CSV line (catalogue.ts quotes every cell and doubles its quotes). */
const csvCells = (line: string) => [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((match) => match[1]!.replace(/""/g, '"'));

interface ClaimLine {
  category: string;
  exceptionFlags: string[];
  exceptionReason?: string;
}

describe('FR-069: one restricted field, the justification of a medical bill, in every output format', () => {
  let h: Harness;
  let A: Company;
  let hr: TestActor;
  let withoutReasonGrant: TestActor;
  let withReasonGrant: TestActor;
  let claimantId: string;
  let claimId: string;

  const reportHeaders = () => REPORTS[REPORT_CODE]!.columns.map((column) => column.header);

  async function confirmedEmployee(): Promise<string> {
    const created = await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A));
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    await h.setStatus(A, id, 'ACTIVE_CONFIRMED');
    return id;
  }

  /** The medical category does not exist until HR creates it (payroll-extras/medical.ts), so its rule goes on the draft policy. */
  async function activateMedicalCategory(): Promise<void> {
    const policy = (await h.call(hr, 'GET', '/v1/expense/policies')).json().items[0] as { id: string; version: number };
    const category = await h.call(hr, 'POST', '/v1/expense/categories', { code: 'MEDICAL', name: 'Medical (synthetic)', limitBasis: 'PER_LINE' });
    expect(category.statusCode, category.body).toBe(201);
    const rule = await h.call(hr, 'POST', `/v1/expense/policies/${policy.id}/rules`, { expectedVersion: policy.version, categoryId: category.json().id, limitAmount: '50000', receiptRequired: false });
    expect(rule.statusCode, rule.body).toBe(201);
    const changed = (await h.call(hr, 'GET', '/v1/expense/policies')).json().items[0] as { id: string; version: number };
    // C4: the policy is activated by someone other than the person who changed it.
    const activator = await h.actor(A, 'HR_ADMINISTRATOR');
    const activated = await h.call(activator, 'POST', `/v1/expense/policies/${changed.id}/activate`, { expectedVersion: changed.version });
    expect(activated.statusCode, activated.body).toBe(200);
  }

  async function submittedMedicalClaim(claimant: TestActor): Promise<string> {
    const receipt = await h.call(claimant, 'POST', '/v1/expense/receipts', { fileName: 'bill.pdf', contentBase64: Buffer.from(`%PDF-1.4\n% synthetic bill ${uniq('bill')}\n%%EOF\n`).toString('base64') });
    expect(receipt.statusCode, receipt.body).toBe(201);
    const line = {
      category: 'MEDICAL',
      expenseDate: LATE_BILL_DATE,
      merchant: 'Synthetic Clinic',
      grossAmount: '1500',
      claimedAmount: '1500',
      description: 'Consultation (synthetic)',
      exceptionReason: MEDICAL_JUSTIFICATION,
      receipt: { receiptId: receipt.json().receiptId as string },
    };
    const created = await h.call(claimant, 'POST', '/v1/expense/claims', { purpose: 'Medical bill (synthetic)', currency: 'INR', lines: [line] });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().claimId as string;
    const version = (await h.call(claimant, 'GET', `/v1/expense/claims/${id}`)).json().version as number;
    const submitted = await h.call(claimant, 'POST', `/v1/expense/claims/${id}/submit`, { expectedVersion: version });
    expect(submitted.statusCode, submitted.body).toBe(200);
    return id;
  }

  async function generatedReport(reader: TestActor, format: 'CSV' | 'XLSX') {
    const requested = await h.call(reader, 'POST', '/v1/reports', { reportCode: REPORT_CODE, filters: PERIOD, format });
    expect(requested.statusCode, requested.body).toBe(202);
    await processReportQueue(h.pool);
    const executionId = requested.json().id as string;
    expect((await h.call(reader, 'GET', `/v1/reports/${executionId}`)).json()).toMatchObject({ state: 'COMPLETED', format });
    const file = await h.call(reader, 'GET', `/v1/reports/${executionId}/download`);
    expect(file.statusCode, file.body).toBe(200);
    return file;
  }

  /** The CSV file's whole text, and its table as header and rows of cells. */
  async function csvExport(reader: TestActor) {
    const file = await generatedReport(reader, 'CSV');
    const [header, ...rows] = csvTable(file.body).trimEnd().split('\r\n').map(csvCells);
    return { text: file.body, header: header!, rows };
  }

  /** Every part of the XLSX workbook as text (it is a ZIP of XML parts), and the report sheet as header and rows. */
  async function xlsxExport(reader: TestActor) {
    const file = await generatedReport(reader, 'XLSX');
    expect(file.headers['content-type']).toBe(XLSX_MEDIA_TYPE);
    const parts = readZip(file.rawPayload);
    const [header, ...rows] = sheetRows(parts.get('xl/worksheets/sheet1.xml')!.toString('utf8'), reportHeaders().length);
    return { parts: [...parts].map(([name, content]) => ({ name, text: content.toString('utf8') })), header: header!, rows };
  }

  const claimColumn = () => reportHeaders().indexOf('Claim');

  beforeAll(async () => {
    h = await startHarness();
    A = await h.makeCompany();
    hr = await h.actor(A, 'HR_ADMINISTRATOR');
    withoutReasonGrant = await h.actor(A, 'HR_ADMINISTRATOR', { extra: EXPENSE_READER });
    withReasonGrant = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [...EXPENSE_READER, REASON_GRANT] });
    await activateMedicalCategory();
    // A submitted claim waits for the claimant's manager, so the manager needs an account to receive the task.
    const managerId = await confirmedEmployee();
    await h.actor(A, 'REPORTING_MANAGER', { employeeId: managerId });
    claimantId = await confirmedEmployee();
    const managed = await h.call(hr, 'POST', `/v1/employees/${claimantId}/manager`, { managerEmployeeId: managerId, effectiveFrom: '2026-01-05' });
    expect(managed.statusCode, managed.body).toBe(200);
    claimId = await submittedMedicalClaim(await h.actor(A, 'EMPLOYEE', { employeeId: claimantId }));
  }, 300_000);

  afterAll(async () => {
    await h?.stop();
  });

  it('FR-069: without the reason grant the justification is absent from the list, the claim view, the CSV export and the XLSX export', async () => {
    // List: the medical claims list shows the claim's line, never its justification.
    const medicalList = await h.call(withoutReasonGrant, 'GET', `/v1/payroll-extras/medical-claims?${new URLSearchParams(PERIOD)}`);
    expect(medicalList.statusCode, medicalList.body).toBe(200);
    expect((medicalList.json().items as { claim_id: string }[]).map((row) => row.claim_id)).toEqual([claimId]);
    expect(medicalList.body).not.toContain(RESTRICTED_MARKER);
    const claimList = await h.call(withoutReasonGrant, 'GET', `/v1/employees/${claimantId}/expense-claims`);
    expect(claimList.statusCode, claimList.body).toBe(200);
    expect((claimList.json().items as { id: string }[]).map((claim) => claim.id)).toEqual([claimId]);
    expect(claimList.body).not.toContain(RESTRICTED_MARKER);

    // Detail: the flagged line is shown with its flag, and the justification field is not there at all.
    const detail = await h.call(withoutReasonGrant, 'GET', `/v1/expense/claims/${claimId}`);
    expect(detail.statusCode, detail.body).toBe(200);
    const [line] = detail.json().lines as ClaimLine[];
    expect(line).toMatchObject({ category: 'MEDICAL', exceptionFlags: ['LATE_SUBMISSION'] });
    expect(line).not.toHaveProperty('exceptionReason');
    expect(detail.body).not.toContain(RESTRICTED_MARKER);

    // CSV: the report's own columns and the claim's row, without the value.
    const csv = await csvExport(withoutReasonGrant);
    expect(csv.header).toEqual(reportHeaders());
    expect(csv.rows.map((row) => row[claimColumn()])).toEqual([claimId]);
    expect(csv.text).not.toContain(RESTRICTED_MARKER);

    // XLSX: the same columns and row on the report sheet, and no part of the workbook holds the value.
    const xlsx = await xlsxExport(withoutReasonGrant);
    expect(xlsx.header).toEqual(reportHeaders());
    expect(xlsx.rows.map((row) => row[claimColumn()])).toEqual([claimId]);
    expect(xlsx.parts.map((part) => part.name)).toContain('xl/worksheets/sheet2.xml');
    for (const part of xlsx.parts) expect(part.text, part.name).not.toContain(RESTRICTED_MARKER);
  });

  it('FR-069: the reason grant shows the justification in the claim view, and still in no list or export', async () => {
    // The restriction is real: the same claim view gives the value to the grant it belongs to.
    const detail = await h.call(withReasonGrant, 'GET', `/v1/expense/claims/${claimId}`);
    expect(detail.statusCode, detail.body).toBe(200);
    expect((detail.json().lines as ClaimLine[])[0]!.exceptionReason).toBe(MEDICAL_JUSTIFICATION);

    // DF02: a private reason is never part of a list or an export, whoever asks for it.
    const medicalList = await h.call(withReasonGrant, 'GET', `/v1/payroll-extras/medical-claims?${new URLSearchParams(PERIOD)}`);
    expect(medicalList.statusCode, medicalList.body).toBe(200);
    expect(medicalList.body).not.toContain(RESTRICTED_MARKER);
    const claimList = await h.call(withReasonGrant, 'GET', `/v1/employees/${claimantId}/expense-claims`);
    expect(claimList.statusCode, claimList.body).toBe(200);
    expect(claimList.body).not.toContain(RESTRICTED_MARKER);
    const csv = await csvExport(withReasonGrant);
    expect(csv.rows.map((row) => row[claimColumn()])).toEqual([claimId]);
    expect(csv.text).not.toContain(RESTRICTED_MARKER);
    const xlsx = await xlsxExport(withReasonGrant);
    expect(xlsx.rows.map((row) => row[claimColumn()])).toEqual([claimId]);
    for (const part of xlsx.parts) expect(part.text, part.name).not.toContain(RESTRICTED_MARKER);
  });
});
