// The approved tax inputs of an employee and financial year (FR-031 "only approved inputs feed the calculation"; FR-036 "annual totals
// reconcile to monthly payroll and past salary"; I-93, decided under owner delegation, 6 Nov 2026; migration 0325). Kept apart from the
// upload code (tax-inputs.ts) so the income tax projection (statutory/evaluate.ts) reads it without the import framework. Reads only;
// the tables exist whether or not this module is active (migrations always apply), and with it inactive nothing is found.
import type { Queryable } from '../../db/queryable.js';
import { requireFiscalYear } from './common.js';

/** SQL: the batch of row alias `q` (a payroll_perquisite or payroll_past_salary row) was APPROVED; only such a revision is ever in tax. */
export const APPROVED_BATCH = (q: string) =>
  `exists (select 1 from payroll_tax_input_decision d where d.company_id = ${q}.company_id and d.import_job_id = ${q}.import_job_id and d.decision = 'APPROVED')`;

/** Salary paid and tax deducted outside this payroll in the year, as an approved PAST_SALARY_V1 row records them. */
export interface PastSalary {
  taxableSalary: string;
  tdsDeducted: string;
}

export interface ApprovedTaxInputs {
  /** The taxable value of the year's perquisites: per month and type, the latest approved revision ("0.00" when none). */
  perquisites: string;
  /** Paid here before this payroll went live (BEFORE_GO_LIVE), its latest approved revision; null while none is approved. */
  beforeGoLive: PastSalary | null;
  /** Paid by an earlier employer this year (PREVIOUS_EMPLOYER), its latest approved revision; null while none is approved. */
  previousEmployer: PastSalary | null;
  /** The year's APPROVED tax adjustments (0326, tax-adjustments.ts), summed with their signs ("0.00" when none). */
  taxAdjustment: string;
}

/**
 * I-93: what the uploads and tax adjustments add to one employee's tax for a financial year (2026-27), approved values only.
 * Perquisites count for every month of the year they are recorded for; nothing is projected forward (a recurring perquisite is
 * uploaded for each month).
 */
export async function approvedTaxInputs(db: Queryable, companyId: string, employeeId: string, fiscalYear: string): Promise<ApprovedTaxInputs> {
  const year = requireFiscalYear(fiscalYear);
  const perquisites = (
    await db.query<{ total: string }>(
      `select coalesce(sum(a.value), 0)::numeric(19, 2)::text as total
         from (select distinct on (q.month, q.perquisite_type) q.value from payroll_perquisite q
                where q.company_id = $1 and q.employee_id = $2 and q.month between $3::date and $4::date and ${APPROVED_BATCH('q')}
                order by q.month, q.perquisite_type, q.revision desc) a`,
      [companyId, employeeId, year.from, year.to],
    )
  ).rows[0]!.total;
  const past = (
    await db.query<{ source: string; taxable: string; tds: string }>(
      `select distinct on (s.source) s.source, s.taxable_salary::text as taxable, s.tds_deducted::text as tds from payroll_past_salary s
        where s.company_id = $1 and s.employee_id = $2 and s.fiscal_year = $3 and ${APPROVED_BATCH('s')}
        order by s.source, s.revision desc`,
      [companyId, employeeId, fiscalYear],
    )
  ).rows;
  const ofSource = (source: string): PastSalary | null => {
    const row = past.find((r) => r.source === source);
    return row ? { taxableSalary: row.taxable, tdsDeducted: row.tds } : null;
  };
  const taxAdjustment = (
    await db.query<{ total: string }>(
      `select coalesce(sum(amount), 0)::numeric(19, 2)::text as total from payroll_tax_adjustment
        where company_id = $1 and employee_id = $2 and fiscal_year = $3 and state = 'APPROVED'`,
      [companyId, employeeId, fiscalYear],
    )
  ).rows[0]!.total;
  return { perquisites, beforeGoLive: ofSource('BEFORE_GO_LIVE'), previousEmployer: ofSource('PREVIOUS_EMPLOYER'), taxAdjustment };
}
