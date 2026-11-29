// Perquisites (CL-085 "Upload Perquisites") and past salary (CL-084 "Upload Past Salary", CL-119), recorded inputs for the income-tax
// projection (FR-039, I-90). Built 11 Nov 2026 from the reference system's upload screens; decided under owner delegation, 6 Nov 2026.
//
// PERQUISITES_V1 (employeeCode, month, perquisiteType, value): the taxable value of a perquisite of the employee for a month (YYYY-MM),
// by a type code the company uses (for example RENT_FREE_ACCOMMODATION); no list of types is configured, so any code is accepted.
// PAST_SALARY_V1 (employeeCode, financialYear, source, fromMonth, toMonth, taxableSalary, tdsDeducted): salary and tax deducted this
// financial year before this payroll ran here (BEFORE_GO_LIVE) or by an earlier employer (PREVIOUS_EMPLOYER), over the months given.
//
// Both are append-only (0270): the same key uploaded again (employee, month and type; employee, year and source) is a new revision that
// supersedes the earlier one, which stays on record; the preview shows the value it replaces. Rows are applied under the caller's row
// scope, never for their own record, only for employees who joined by the month (or, for an earlier employer, whose months end by the
// month of joining), and never for a month that has not started. A BEFORE_GO_LIVE period may not overlap the employee's processed
// (PROCESSED_LOCKED) payroll, which the projection already counts.
//
// Approval (FR-031 "only approved inputs feed the calculation"; I-93, decided under owner delegation, 6 Nov 2026; 0325). A committed
// batch waits for one decision, APPROVED or REJECTED with a reason, by an approver holding payroll_tax_input.approve.amount who did not
// upload it (maker-checker, as every payroll approval), is not linked to any employee in it (C4), and whose row scope covers all of
// them (decideTaxInputBatch). The decision is audited and recorded once (append-only; the database guard holds the same rules). Per key,
// the latest revision whose batch is APPROVED is the value in tax; a later revision awaiting its decision, or rejected, changes nothing.
// A past salary batch is approved only while its BEFORE_GO_LIVE months still do not overlap processed payroll.
//
// What they feed (FR-036 "annual totals reconcile to monthly payroll and past salary"; I-93): the TDS projection in payroll and the TDS
// of a final settlement (statutory/evaluate.ts taxFactsOfYear, through approved-inputs.ts) take the approved values of the year: salary
// paid here before go-live into the year's salary and its TDS into what was already deducted, perquisites into the year's salary, and
// an earlier employer's salary and TDS in place of the declaration's Form 12B figures. One approved after a calculation refuses its
// processing (STATUTORY_CHANGED, taxInputs). Form 16 Part B (tax-declarations/form16.ts) reads the same approved values the same way.
import type pg from 'pg';
import type { Queryable } from '../../db/queryable.js';
import { HttpError, notFound } from '../../http/errors.js';
import { reassertAccess } from '../../http/guard.js';
import { type AccessGrant, canAccessEmployee, employeeScopePredicate, SqlParams } from '../access/authorize.js';
import { markRepeats, parseTemplate, RowError, type Template } from '../imports/batch.js';
import type { BatchSpec } from '../imports/jobs.js';
// The payroll core's checks, so a refusal reads as it does for payroll inputs (SCOPE_INCOMPLETE, REASON_REQUIRED).
import { requireFullScope, requireText } from '../payroll/common.js';
import { APPROVED_BATCH } from './approved-inputs.js';
import { AMOUNT, auditChange, fiscalYearBounds, fiscalYearOfMonth, MONTH, requireFiscalYear } from './common.js';

/** I-93: how the recorded values reach tax, as the year view states it. */
export const TDS_PROJECTION_NOTICE = {
  status: 'FED_WHEN_APPROVED',
  reason:
    'Only values whose batch is approved feed the TDS projection and the TDS of a final settlement: salary before go-live and its TDS, perquisites, and an earlier employer’s salary and TDS, which replace the declaration’s Form 12B figures. A value awaiting approval, or rejected, changes no tax; the approved one before it stays in use.',
} as const;

/** I-93: the state of a committed batch, and of the values it recorded, before its decision. */
export const AWAITING_APPROVAL = 'AWAITING_APPROVAL';

const TYPE = /^[A-Z][A-Z0-9_]{0,39}$/;
export const PAST_SALARY_SOURCES = ['BEFORE_GO_LIVE', 'PREVIOUS_EMPLOYER'] as const;

/** The employee a row names, in the caller's scope and never their own; the month of joining is returned for the row checks. */
async function rowEmployee(client: Queryable, grant: AccessGrant, code: string): Promise<{ id: string; joiningMonth: string }> {
  const e = (
    await client.query<{ id: string; joining_month: string; draft: boolean }>(
      `select e.id, to_char(e.joining_date, 'YYYY-MM') as joining_month, st.code = 'DRAFT' as draft
         from employee e join reference_value st on st.company_id = e.company_id and st.id = e.status_id
        where e.company_id = $1 and e.employee_code = $2`,
      [grant.companyId, code.toUpperCase()],
    )
  ).rows[0];
  if (!e || e.draft) throw new RowError('UNKNOWN_EMPLOYEE');
  // Nothing about an employee outside the row scope is read; nobody records their own tax inputs.
  if (!(await canAccessEmployee(client, grant, e.id))) throw new RowError('OUT_OF_SCOPE');
  const own =
    grant.linkedEmployeeId === e.id ||
    ((await client.query(`select 1 from user_employee_link where company_id = $1 and user_id = $2 and employee_id = $3`, [grant.companyId, grant.userId, e.id])).rowCount ?? 0) > 0;
  if (own) throw new RowError('OWN_RECORD');
  return { id: e.id, joiningMonth: e.joining_month };
}

// ---------------------------------------------------------------------------------------------------------------
// PERQUISITES_V1
// ---------------------------------------------------------------------------------------------------------------
const PERQ_COLUMNS = ['employeeCode', 'month', 'perquisiteType', 'value'] as const;
type PerqColumn = (typeof PERQ_COLUMNS)[number];
export const PERQUISITES_TEMPLATE: Template<PerqColumn> = { code: 'PERQUISITES_V1', columns: PERQ_COLUMNS };
const perqKey = (row: Record<PerqColumn, string>) => `${row.employeeCode.toUpperCase()}@${row.month}@${row.perquisiteType.toUpperCase()}`;

export function perquisiteSpec(jobId: string | null): BatchSpec<PerqColumn> {
  return {
    kind: 'payroll_perquisite',
    template: PERQUISITES_TEMPLATE,
    parse: (bytes) => markRepeats(parseTemplate(bytes, PERQUISITES_TEMPLATE), perqKey, 'DUPLICATE_IN_BATCH'),
    keyOf: (row, n) => (row.employeeCode ? perqKey(row) : `ROW-${n}`),
    async apply(client: pg.PoolClient, grant: AccessGrant, row) {
      if (!MONTH.test(row.month)) throw new RowError('INVALID_MONTH');
      if (row.month > grant.businessDate.slice(0, 7)) throw new RowError('FUTURE_MONTH');
      const type = row.perquisiteType.toUpperCase();
      if (!TYPE.test(type)) throw new RowError('INVALID_PERQUISITE_TYPE');
      if (!AMOUNT.test(row.value)) throw new RowError('INVALID_VALUE');
      const e = await rowEmployee(client, grant, row.employeeCode);
      if (row.month < e.joiningMonth) throw new RowError('NOT_EMPLOYED_IN_MONTH');
      await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`payroll_perquisite:${grant.companyId}:${e.id}:${row.month}:${type}`]);
      const prior = (
        await client.query<{ revision: number; value: string }>(
          `select revision, value::text as value from payroll_perquisite where company_id = $1 and employee_id = $2 and month = ($3 || '-01')::date and perquisite_type = $4
            order by revision desc limit 1`,
          [grant.companyId, e.id, row.month, type],
        )
      ).rows[0];
      await client.query(
        `insert into payroll_perquisite (company_id, employee_id, month, perquisite_type, value, revision, import_job_id, created_by, acting_assignment_id)
         values ($1, $2, ($3 || '-01')::date, $4, $5, $6, $7, $8, $9)`,
        [grant.companyId, e.id, row.month, type, row.value, (prior?.revision ?? 0) + 1, jobId, grant.userId, grant.assignmentId],
      );
      return { value: { from: prior?.value ?? null, to: Number(row.value).toFixed(2) } };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// PAST_SALARY_V1
// ---------------------------------------------------------------------------------------------------------------
const PAST_COLUMNS = ['employeeCode', 'financialYear', 'source', 'fromMonth', 'toMonth', 'taxableSalary', 'tdsDeducted'] as const;
type PastColumn = (typeof PAST_COLUMNS)[number];
export const PAST_SALARY_TEMPLATE: Template<PastColumn> = { code: 'PAST_SALARY_V1', columns: PAST_COLUMNS };
const pastKey = (row: Record<PastColumn, string>) => `${row.employeeCode.toUpperCase()}@${row.financialYear}@${row.source.toUpperCase()}`;

export function pastSalarySpec(jobId: string | null): BatchSpec<PastColumn> {
  return {
    kind: 'payroll_past_salary',
    template: PAST_SALARY_TEMPLATE,
    parse: (bytes) => markRepeats(parseTemplate(bytes, PAST_SALARY_TEMPLATE), pastKey, 'DUPLICATE_IN_BATCH'),
    keyOf: (row, n) => (row.employeeCode ? pastKey(row) : `ROW-${n}`),
    async apply(client: pg.PoolClient, grant: AccessGrant, row) {
      const fy = fiscalYearBounds(row.financialYear);
      if (!fy) throw new RowError('INVALID_FISCAL_YEAR');
      const source = row.source.toUpperCase() as (typeof PAST_SALARY_SOURCES)[number];
      if (!PAST_SALARY_SOURCES.includes(source)) throw new RowError('INVALID_SOURCE');
      if (!MONTH.test(row.fromMonth) || !MONTH.test(row.toMonth) || row.fromMonth > row.toMonth) throw new RowError('INVALID_MONTHS');
      if (fiscalYearOfMonth(row.fromMonth) !== row.financialYear || fiscalYearOfMonth(row.toMonth) !== row.financialYear) throw new RowError('MONTHS_OUTSIDE_YEAR');
      if (row.toMonth > grant.businessDate.slice(0, 7)) throw new RowError('FUTURE_MONTH');
      if (!AMOUNT.test(row.taxableSalary) || !AMOUNT.test(row.tdsDeducted)) throw new RowError('INVALID_AMOUNT');
      const e = await rowEmployee(client, grant, row.employeeCode);
      if (source === 'BEFORE_GO_LIVE') {
        if (row.fromMonth < e.joiningMonth) throw new RowError('NOT_EMPLOYED_IN_MONTH');
        // The projection already counts processed payroll: a pre-go-live period may not overlap it.
        const overlap = await client.query(
          `select 1 from payroll_record r join payroll_run ru on ru.company_id = r.company_id and ru.id = r.run_id and ru.state = 'PROCESSED_LOCKED'
            where r.company_id = $1 and r.employee_id = $2 and r.calculation_status = 'CALCULATED'
              and ru.service_start <= ($4 || '-01')::date + interval '1 month' - interval '1 day' and ru.service_end >= ($3 || '-01')::date limit 1`,
          [grant.companyId, e.id, row.fromMonth, row.toMonth],
        );
        if (overlap.rowCount) throw new RowError('OVERLAPS_PROCESSED_PAYROLL');
      } else if (row.toMonth > e.joiningMonth) {
        // An earlier employer's months end by the month this employment began.
        throw new RowError('AFTER_JOINING');
      }
      await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`payroll_past_salary:${grant.companyId}:${e.id}:${row.financialYear}:${source}`]);
      const prior = (
        await client.query<{ revision: number; taxable: string; tds: string }>(
          `select revision, taxable_salary::text as taxable, tds_deducted::text as tds from payroll_past_salary
            where company_id = $1 and employee_id = $2 and fiscal_year = $3 and source = $4 order by revision desc limit 1`,
          [grant.companyId, e.id, row.financialYear, source],
        )
      ).rows[0];
      await client.query(
        `insert into payroll_past_salary (company_id, employee_id, fiscal_year, source, from_month, to_month, taxable_salary, tds_deducted, revision, import_job_id, created_by, acting_assignment_id)
         values ($1, $2, $3, $4, ($5 || '-01')::date, ($6 || '-01')::date, $7, $8, $9, $10, $11, $12)`,
        [grant.companyId, e.id, row.financialYear, source, row.fromMonth, row.toMonth, row.taxableSalary, row.tdsDeducted, (prior?.revision ?? 0) + 1, jobId, grant.userId, grant.assignmentId],
      );
      return {
        taxableSalary: { from: prior?.taxable ?? null, to: Number(row.taxableSalary).toFixed(2) },
        tdsDeducted: { from: prior?.tds ?? null, to: Number(row.tdsDeducted).toFixed(2) },
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The view: what is recorded for a financial year
// ---------------------------------------------------------------------------------------------------------------
/**
 * SQL: the approval state of the batch that recorded row alias `x` (I-93): its decision, or AWAITING_APPROVAL while there is none.
 */
const approvalOf = (x: string) =>
  `coalesce((select d.decision from payroll_tax_input_decision d where d.company_id = ${x}.company_id and d.import_job_id = ${x}.import_job_id), '${AWAITING_APPROVAL}')`;

/**
 * The recorded perquisites (current revision per employee, month and type) and past salary (current revision per employee and source)
 * of a financial year, for the employees in the caller's row scope (never their own), by employee code; `search` narrows by code or name.
 * Each shows its approval state and `inTax`: the latest APPROVED revision of its key, the one the income tax projection reads (null
 * while none is approved).
 */
export async function listTaxInputs(db: Queryable, grant: AccessGrant, q: { fiscalYear: string; search?: string | undefined; employeeId?: string | undefined }) {
  const fy = requireFiscalYear(q.fiscalYear);
  const p = new SqlParams([grant.companyId, fy.from, fy.to, q.fiscalYear]);
  const scope = employeeScopePredicate(grant, { company: 'e.company_id', employee: 'e.id' }, p);
  const own = `not exists (select 1 from user_employee_link u where u.company_id = e.company_id and u.user_id = ${p.add(grant.userId)}::uuid and u.employee_id = e.id)`;
  let search = '';
  if (q.search?.trim()) {
    const pattern = p.add(`%${q.search.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    search = `and (e.employee_code ilike ${pattern} or e.display_name ilike ${pattern})`;
  }
  const one = q.employeeId ? `and e.id = ${p.add(q.employeeId)}::uuid` : '';
  // Both queries share the parameters; each names the year's bounds and label, typed, so no parameter is left without a type.
  const where = `e.company_id = $1 and ${scope} and ${own} ${search} ${one} and $2::date <= $3::date and $4::text is not null`;
  const perquisites = (
    await db.query<{
      employee_id: string;
      employee_code: string;
      display_name: string;
      month: string;
      type: string;
      value: string;
      revision: number;
      recorded_at: Date;
      approval: string;
      tax_revision: number | null;
      tax_value: string | null;
    }>(
      `select e.id as employee_id, e.employee_code, e.display_name, to_char(x.month, 'YYYY-MM') as month, x.perquisite_type as type, x.value::text as value, x.revision, x.created_at as recorded_at,
              ${approvalOf('x')} as approval, a.revision as tax_revision, a.value::text as tax_value
         from employee e
         join lateral (select distinct on (q.month, q.perquisite_type) q.* from payroll_perquisite q
                        where q.company_id = e.company_id and q.employee_id = e.id and q.month between $2::date and $3::date
                        order by q.month, q.perquisite_type, q.revision desc) x on true
         left join lateral (select q.revision, q.value from payroll_perquisite q
                             where q.company_id = x.company_id and q.employee_id = x.employee_id and q.month = x.month and q.perquisite_type = x.perquisite_type and ${APPROVED_BATCH('q')}
                             order by q.revision desc limit 1) a on true
        where ${where}
        order by e.employee_code, x.month, x.perquisite_type`,
      p.values,
    )
  ).rows;
  const past = (
    await db.query<{
      employee_id: string;
      employee_code: string;
      display_name: string;
      source: string;
      from_month: string;
      to_month: string;
      taxable: string;
      tds: string;
      revision: number;
      recorded_at: Date;
      approval: string;
      tax_revision: number | null;
      tax_taxable: string | null;
      tax_tds: string | null;
    }>(
      `select e.id as employee_id, e.employee_code, e.display_name, x.source, to_char(x.from_month, 'YYYY-MM') as from_month, to_char(x.to_month, 'YYYY-MM') as to_month,
              x.taxable_salary::text as taxable, x.tds_deducted::text as tds, x.revision, x.created_at as recorded_at,
              ${approvalOf('x')} as approval, a.revision as tax_revision, a.taxable_salary::text as tax_taxable, a.tds_deducted::text as tax_tds
         from employee e
         join lateral (select distinct on (s.source) s.* from payroll_past_salary s
                        where s.company_id = e.company_id and s.employee_id = e.id and s.fiscal_year = $4
                        order by s.source, s.revision desc) x on true
         left join lateral (select s.revision, s.taxable_salary, s.tds_deducted from payroll_past_salary s
                             where s.company_id = x.company_id and s.employee_id = x.employee_id and s.fiscal_year = x.fiscal_year and s.source = x.source and ${APPROVED_BATCH('s')}
                             order by s.revision desc limit 1) a on true
        where ${where}
        order by e.employee_code, x.source`,
      p.values,
    )
  ).rows;
  const byEmployee = new Map<string, { employeeId: string; employeeCode: string; employeeName: string; perquisites: unknown[]; pastSalary: unknown[] }>();
  const entry = (r: { employee_id: string; employee_code: string; display_name: string }) => {
    let item = byEmployee.get(r.employee_id);
    if (!item) {
      item = { employeeId: r.employee_id, employeeCode: r.employee_code, employeeName: r.display_name, perquisites: [], pastSalary: [] };
      byEmployee.set(r.employee_id, item);
    }
    return item;
  };
  for (const r of perquisites) {
    entry(r).perquisites.push({
      month: r.month,
      perquisiteType: r.type,
      value: r.value,
      revision: r.revision,
      recordedAt: r.recorded_at,
      approval: r.approval,
      inTax: r.tax_revision === null ? null : { revision: r.tax_revision, value: r.tax_value },
    });
  }
  for (const r of past) {
    entry(r).pastSalary.push({
      source: r.source,
      fromMonth: r.from_month,
      toMonth: r.to_month,
      taxableSalary: r.taxable,
      tdsDeducted: r.tds,
      revision: r.revision,
      recordedAt: r.recorded_at,
      approval: r.approval,
      inTax: r.tax_revision === null ? null : { revision: r.tax_revision, taxableSalary: r.tax_taxable, tdsDeducted: r.tax_tds },
    });
  }
  return {
    fiscalYear: q.fiscalYear,
    tdsProjection: TDS_PROJECTION_NOTICE,
    items: [...byEmployee.values()].sort((a, b) => a.employeeCode.localeCompare(b.employeeCode)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// FR-031 approval of a committed batch (I-93, 0325)
// ---------------------------------------------------------------------------------------------------------------
/** The import kinds of the two uploads (their batch specs' `kind`); only their committed batches are decided. */
export const TAX_INPUT_KINDS = ['payroll_perquisite', 'payroll_past_salary'] as const;
/** The approval states a batch, and each value it recorded, can be in. */
export const TAX_INPUT_APPROVAL_STATES = [AWAITING_APPROVAL, 'APPROVED', 'REJECTED'] as const;
/** Batches listed per call, newest first (an engineering bound, as the payroll input batch list's). */
export const TAX_INPUT_BATCH_LIST_CAP = 200;

/** SQL: the employees with a row in batch `$2` (company `$1`), from either upload. */
const BATCH_EMPLOYEES = `select employee_id from payroll_perquisite where company_id = $1 and import_job_id = $2
                         union select employee_id from payroll_past_salary where company_id = $1 and import_job_id = $2`;

/** The batch summary the queue and a decision answer with (operational facts and the decision; the values are in the detail). */
const BATCH_VIEW = `select j.id, j.kind, j.template_code as "template", j.file_name as "fileName", j.accepted_count as "rowCount", j.submitted_by as "submittedBy",
         j.updated_at as "committedAt", coalesce(d.decision, '${AWAITING_APPROVAL}') as "state", d.reason, d.decided_by as "decidedBy", d.decided_at as "decidedAt"
    from import_job j
    left join payroll_tax_input_decision d on d.company_id = j.company_id and d.import_job_id = j.id`;

type BatchSummary = { id: string; kind: string; submittedBy: string; state: string } & Record<string, unknown>;
const asSeen = (grant: AccessGrant, b: BatchSummary) => ({ ...b, yours: b.submittedBy === grant.userId });

/**
 * The committed perquisite and past salary batches with a row of someone in the caller's row scope (never only their own), newest first,
 * each with its approval state (`state` narrows to one); `yours` marks a batch the caller uploaded, which someone else decides.
 */
export async function listTaxInputBatches(db: Queryable, grant: AccessGrant, q: { state?: (typeof TAX_INPUT_APPROVAL_STATES)[number] | undefined }) {
  const p = new SqlParams([grant.companyId, [...TAX_INPUT_KINDS], q.state ?? null, TAX_INPUT_BATCH_LIST_CAP]);
  const scope = employeeScopePredicate(grant, { company: 'e.company_id', employee: 'e.id' }, p);
  const notOwn = `not exists (select 1 from user_employee_link u where u.company_id = e.company_id and u.user_id = ${p.add(grant.userId)}::uuid and u.employee_id = e.id)`;
  const someoneInScope = (table: string) =>
    `exists (select 1 from ${table} r join employee e on e.company_id = r.company_id and e.id = r.employee_id
              where r.company_id = j.company_id and r.import_job_id = j.id and ${scope} and ${notOwn})`;
  const items = (
    await db.query<BatchSummary>(
      `${BATCH_VIEW}
        where j.company_id = $1 and j.kind = any($2::text[]) and j.state = 'COMMITTED'
          and ($3::text is null or coalesce(d.decision, '${AWAITING_APPROVAL}') = $3::text)
          and (${someoneInScope('payroll_perquisite')} or ${someoneInScope('payroll_past_salary')})
        order by j.updated_at desc, j.id desc limit $4`,
      p.values,
    )
  ).rows;
  return { items: items.map((b) => asSeen(grant, b)) };
}

/**
 * One committed batch with the values it recorded for employees in the caller's row scope (never their own); `scopeComplete` says
 * whether that is every row, as a decision needs.
 */
export async function taxInputBatchDetail(db: Queryable, grant: AccessGrant, jobId: string) {
  const b = (await db.query<BatchSummary>(`${BATCH_VIEW} where j.company_id = $1 and j.id = $2 and j.kind = any($3::text[]) and j.state = 'COMMITTED'`, [grant.companyId, jobId, [...TAX_INPUT_KINDS]])).rows[0];
  if (!b) throw notFound();
  const p = new SqlParams([grant.companyId, jobId]);
  const scope = employeeScopePredicate(grant, { company: 'e.company_id', employee: 'e.id' }, p);
  const visible = `${scope} and not exists (select 1 from user_employee_link u where u.company_id = e.company_id and u.user_id = ${p.add(grant.userId)}::uuid and u.employee_id = e.id)`;
  const perquisites = (
    await db.query(
      `select e.employee_code as "employeeCode", e.display_name as "employeeName", to_char(q.month, 'YYYY-MM') as month, q.perquisite_type as "perquisiteType",
              q.value::text as value, q.revision
         from payroll_perquisite q join employee e on e.company_id = q.company_id and e.id = q.employee_id
        where q.company_id = $1 and q.import_job_id = $2 and ${visible}
        order by e.employee_code, q.month, q.perquisite_type`,
      p.values,
    )
  ).rows;
  const pastSalary = (
    await db.query(
      `select e.employee_code as "employeeCode", e.display_name as "employeeName", s.fiscal_year as "financialYear", s.source, to_char(s.from_month, 'YYYY-MM') as "fromMonth",
              to_char(s.to_month, 'YYYY-MM') as "toMonth", s.taxable_salary::text as "taxableSalary", s.tds_deducted::text as "tdsDeducted", s.revision
         from payroll_past_salary s join employee e on e.company_id = s.company_id and e.id = s.employee_id
        where s.company_id = $1 and s.import_job_id = $2 and ${visible}
        order by e.employee_code, s.fiscal_year, s.source`,
      p.values,
    )
  ).rows;
  return { ...asSeen(grant, b), scopeComplete: perquisites.length + pastSalary.length === Number(b.rowCount), perquisites, pastSalary };
}

/**
 * FR-031, I-93: the one decision on a committed batch. The caller holds payroll_tax_input.approve.amount (resolved again after the batch's
 * lock, as a payroll input reversal does), did not upload it (NOT_INDEPENDENT), covers every employee in it with their row scope
 * (SCOPE_INCOMPLETE) and is linked to none of them (SELF_ACTION_NOT_ALLOWED). A rejection needs a reason (REASON_REQUIRED). An approved
 * past salary batch still may not overlap processed payroll here (OVERLAPS_PROCESSED_PAYROLL), as at upload: payroll processed since
 * would be counted twice. Audited with the batch's kind, rows and employees, never its amounts.
 */
export async function decideTaxInputBatch(tx: Queryable, grant: AccessGrant, jobId: string, input: { decision: 'APPROVE' | 'REJECT'; reason?: string | undefined }) {
  // A batch not yet committed is its uploader's alone (imports/jobs.ts), so it reads as missing here.
  const b = (
    await tx.query<{ kind: string; submitted_by: string; accepted_count: number }>(
      `select kind, submitted_by, accepted_count from import_job where company_id = $1 and id = $2 and kind = any($3::text[]) and state = 'COMMITTED' for update`,
      [grant.companyId, jobId, [...TAX_INPUT_KINDS]],
    )
  ).rows[0];
  if (!b) throw notFound();
  await reassertAccess(tx, grant, 'payroll_tax_input', 'approve', ['amount']);
  const decided = await tx.query(`select 1 from payroll_tax_input_decision where company_id = $1 and import_job_id = $2`, [grant.companyId, jobId]);
  if (decided.rowCount) throw new HttpError(409, 'ALREADY_DECIDED', 'This batch has already been decided');
  if (b.submitted_by === grant.userId) throw new HttpError(403, 'NOT_INDEPENDENT', 'The preparer of a batch does not decide it');
  const employees = (await tx.query<{ employee_id: string }>(BATCH_EMPLOYEES, [grant.companyId, jobId])).rows.map((r) => r.employee_id);
  await requireFullScope(tx, grant, employees);
  const own = await tx.query(`select 1 from user_employee_link where company_id = $1 and user_id = $2 and employee_id = any($3::uuid[]) limit 1`, [grant.companyId, grant.userId, employees]);
  if (own.rowCount) throw new HttpError(403, 'SELF_ACTION_NOT_ALLOWED', 'The batch holds your own record; another approver decides it');
  const decision = input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  // A rejection says why; an approval may.
  let reason: string | null = null;
  if (decision === 'REJECTED' || input.reason?.trim()) reason = requireText(input.reason, 'reason', 500);
  if (decision === 'APPROVED' && b.kind === 'payroll_past_salary') {
    // The upload's rule (pastSalarySpec), again at approval: months before go-live never overlap payroll processed here.
    const overlap = await tx.query(
      `select 1 from payroll_past_salary s
         join payroll_record r on r.company_id = s.company_id and r.employee_id = s.employee_id and r.calculation_status = 'CALCULATED'
         join payroll_run ru on ru.company_id = r.company_id and ru.id = r.run_id and ru.state = 'PROCESSED_LOCKED'
        where s.company_id = $1 and s.import_job_id = $2 and s.source = 'BEFORE_GO_LIVE'
          and ru.service_start <= s.to_month + interval '1 month' - interval '1 day' and ru.service_end >= s.from_month
        limit 1`,
      [grant.companyId, jobId],
    );
    if (overlap.rowCount) throw new HttpError(409, 'OVERLAPS_PROCESSED_PAYROLL', 'Months of this past salary overlap payroll processed here since the upload; reject it and upload the months before go-live only');
  }
  await tx.query(`insert into payroll_tax_input_decision (company_id, import_job_id, decision, reason, decided_by, acting_assignment_id) values ($1, $2, $3, $4, $5, $6)`, [
    grant.companyId,
    jobId,
    decision,
    reason,
    grant.userId,
    grant.assignmentId,
  ]);
  await auditChange(tx, grant, {
    resource: 'payroll_tax_input_batch',
    recordKey: jobId,
    action: input.decision,
    before: { operational: { state: AWAITING_APPROVAL } },
    after: { operational: { state: decision, kind: b.kind, rows: b.accepted_count, employeeIds: employees } },
    reason,
  });
  return taxInputBatchDetail(tx, grant, jobId);
}

/** A 422 for a financial year label that is not one (the routes' query check). */
export function assertFiscalYear(label: string): void {
  if (!fiscalYearBounds(label)) throw new HttpError(422, 'INVALID_FISCAL_YEAR', 'A financial year looks like 2026-27');
}
