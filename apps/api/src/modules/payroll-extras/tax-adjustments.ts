// Tax adjustments (FR-036 "a tax adjustment has a reason and audit trail"; I-93, decided under owner delegation, 6 Nov 2026; 0326).
//
// An amount added to (positive) or taken from (negative) one employee's income tax for a financial year, always with its reason.
// Proposed under payroll_tax_input.adjust.amount for an employee in the caller's row scope, never their own record; decided once under
// payroll_tax_input.approve.amount by someone else (NOT_INDEPENDENT), never by anyone linked to the employee, a rejection with its
// reason. Only an APPROVED adjustment changes tax: the TDS projection and a final settlement's TDS recover the year's tax plus the
// approved adjustments (statutory/evaluate.ts taxFactsOfYear), and their workings show the adjustment and the tax due. Every step is
// audited, and nothing is edited or deleted (the database guard holds the same rules): a wrong approved adjustment is undone by one of
// the opposite amount. The list of a year's adjustments, with their reasons, proposers and deciders, is the adjustment register.
import type { Queryable } from '../../db/queryable.js';
import { HttpError, notFound, stale } from '../../http/errors.js';
import { reassertAccess } from '../../http/guard.js';
import { type AccessGrant, canAccessEmployee, employeeScopePredicate, SqlParams } from '../access/authorize.js';
import { requireText, userIsEmployee } from '../payroll/common.js';
import { auditChange, requireFiscalYear } from './common.js';

/** A signed amount with at most two decimals, as the column holds it. */
const SIGNED_AMOUNT = /^-?\d{1,15}(\.\d{1,2})?$/;
/** Zero in any spelling: an adjustment of nothing is not one. */
const ZERO_AMOUNT = /^-?0+(\.0+)?$/;
/** The longest reason the column takes. */
const REASON_MAX_LENGTH = 500;
export const TAX_ADJUSTMENT_STATES = ['PROPOSED', 'APPROVED', 'REJECTED'] as const;

export interface TaxAdjustmentInput {
  employeeCode: string;
  fiscalYear: string;
  amount: string;
  reason?: string | undefined;
}

const ADJUSTMENT_VIEW = `select a.id, a.employee_id as "employeeId", e.employee_code as "employeeCode", e.display_name as "employeeName", a.fiscal_year as "fiscalYear",
         a.amount::text as amount, a.reason, a.state, a.proposed_by as "proposedBy", a.proposed_at as "proposedAt", a.decided_by as "decidedBy",
         a.decided_at as "decidedAt", a.decision_reason as "decisionReason", a.version
    from payroll_tax_adjustment a join employee e on e.company_id = a.company_id and e.id = a.employee_id`;

type AdjustmentRow = { id: string; proposedBy: string } & Record<string, unknown>;
/** `yours` marks an adjustment the caller proposed, which someone else decides. */
const asSeen = (grant: AccessGrant, a: AdjustmentRow) => ({ ...a, yours: a.proposedBy === grant.userId });

async function adjustmentView(db: Queryable, grant: AccessGrant, id: string) {
  return asSeen(grant, (await db.query<AdjustmentRow>(`${ADJUSTMENT_VIEW} where a.company_id = $1 and a.id = $2`, [grant.companyId, id])).rows[0]!);
}

/** C4: refused when the caller is, or was, linked to the employee. */
async function refuseOwnRecord(db: Queryable, grant: AccessGrant, employeeId: string): Promise<void> {
  if (grant.linkedEmployeeId === employeeId || (await userIsEmployee(db, grant.companyId, grant.userId, employeeId))) {
    throw new HttpError(403, 'SELF_ACTION_NOT_ALLOWED', 'An adjustment of your own tax is proposed and decided by others');
  }
}

/** The employee an adjustment names by code: someone in the caller's row scope (anyone else reads as missing), never a draft. */
async function employeeInScope(db: Queryable, grant: AccessGrant, code: string): Promise<string> {
  const e = (
    await db.query<{ id: string; draft: boolean }>(
      `select e.id, st.code = 'DRAFT' as draft from employee e join reference_value st on st.company_id = e.company_id and st.id = e.status_id
        where e.company_id = $1 and e.employee_code = $2`,
      [grant.companyId, code.trim().toUpperCase()],
    )
  ).rows[0];
  if (!e || e.draft || !(await canAccessEmployee(db, grant, e.id))) throw new HttpError(404, 'UNKNOWN_EMPLOYEE', 'No employee in your scope has this employee code');
  return e.id;
}

/** FR-036: a proposed adjustment, with its reason (REASON_REQUIRED) and a non-zero signed amount (INVALID_AMOUNT); it changes no tax yet. */
export async function proposeTaxAdjustment(tx: Queryable, grant: AccessGrant, input: TaxAdjustmentInput) {
  requireFiscalYear(input.fiscalYear);
  const amount = input.amount.trim();
  if (!SIGNED_AMOUNT.test(amount) || ZERO_AMOUNT.test(amount)) {
    throw new HttpError(422, 'INVALID_AMOUNT', 'The adjustment is a non-zero amount with at most 2 decimals: positive adds tax, negative takes it off');
  }
  const reason = requireText(input.reason, 'reason', REASON_MAX_LENGTH);
  const employeeId = await employeeInScope(tx, grant, input.employeeCode);
  await refuseOwnRecord(tx, grant, employeeId);
  const id = (
    await tx.query<{ id: string }>(
      `insert into payroll_tax_adjustment (company_id, employee_id, fiscal_year, amount, reason, proposed_by, proposed_assignment_id) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [grant.companyId, employeeId, input.fiscalYear, amount, reason, grant.userId, grant.assignmentId],
    )
  ).rows[0]!.id;
  await auditChange(tx, grant, {
    resource: 'payroll_tax_adjustment',
    recordKey: id,
    action: 'PROPOSE',
    newVersion: 1,
    after: { operational: { employeeId, fiscalYear: input.fiscalYear, state: 'PROPOSED' }, amount: { amount } },
    reason,
  });
  return adjustmentView(tx, grant, id);
}

/**
 * FR-036, I-93: the one decision on a proposed adjustment. The caller holds payroll_tax_input.approve.amount (resolved again after the
 * adjustment's lock), has the employee in row scope (anyone else's reads as missing), did not propose it (NOT_INDEPENDENT) and is not
 * linked to the employee (SELF_ACTION_NOT_ALLOWED). A rejection needs a reason (REASON_REQUIRED).
 */
export async function decideTaxAdjustment(tx: Queryable, grant: AccessGrant, id: string, input: { decision: 'APPROVE' | 'REJECT'; reason?: string | undefined; expectedVersion: number }) {
  const a = (
    await tx.query<{ employee_id: string; state: string; proposed_by: string; version: number }>(
      `select employee_id, state, proposed_by, version from payroll_tax_adjustment where company_id = $1 and id = $2 for update`,
      [grant.companyId, id],
    )
  ).rows[0];
  if (!a || !(await canAccessEmployee(tx, grant, a.employee_id))) throw notFound();
  await reassertAccess(tx, grant, 'payroll_tax_input', 'approve', ['amount']);
  if (a.version !== input.expectedVersion) stale();
  if (a.state !== 'PROPOSED') throw new HttpError(409, 'ALREADY_DECIDED', 'This adjustment has already been decided');
  if (a.proposed_by === grant.userId) throw new HttpError(403, 'NOT_INDEPENDENT', 'Whoever proposed an adjustment does not decide it');
  await refuseOwnRecord(tx, grant, a.employee_id);
  const state = input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  // A rejection says why; an approval may.
  let reason: string | null = null;
  if (state === 'REJECTED' || input.reason?.trim()) reason = requireText(input.reason, 'reason', REASON_MAX_LENGTH);
  await tx.query(
    `update payroll_tax_adjustment set state = $3, decided_at = now(), decided_by = $4, decided_assignment_id = $5, decision_reason = $6, version = version + 1
      where company_id = $1 and id = $2`,
    [grant.companyId, id, state, grant.userId, grant.assignmentId, reason],
  );
  await auditChange(tx, grant, {
    resource: 'payroll_tax_adjustment',
    recordKey: id,
    action: input.decision,
    priorVersion: a.version,
    newVersion: a.version + 1,
    before: { operational: { state: 'PROPOSED' } },
    after: { operational: { state } },
    reason,
  });
  return adjustmentView(tx, grant, id);
}

/**
 * The adjustment register of a financial year: every adjustment of an employee in the caller's row scope (never their own), in every
 * state, with its amount, reason, proposer and decider; `employeeId` and `state` narrow it.
 */
export async function listTaxAdjustments(
  db: Queryable,
  grant: AccessGrant,
  q: { fiscalYear: string; employeeId?: string | undefined; state?: (typeof TAX_ADJUSTMENT_STATES)[number] | undefined },
) {
  requireFiscalYear(q.fiscalYear);
  const p = new SqlParams([grant.companyId, q.fiscalYear]);
  const scope = employeeScopePredicate(grant, { company: 'e.company_id', employee: 'e.id' }, p);
  const notOwn = `not exists (select 1 from user_employee_link u where u.company_id = e.company_id and u.user_id = ${p.add(grant.userId)}::uuid and u.employee_id = e.id)`;
  const one = q.employeeId ? `and a.employee_id = ${p.add(q.employeeId)}::uuid` : '';
  const inState = q.state ? `and a.state = ${p.add(q.state)}` : '';
  const items = (
    await db.query<AdjustmentRow>(`${ADJUSTMENT_VIEW} where a.company_id = $1 and a.fiscal_year = $2 and ${scope} and ${notOwn} ${one} ${inState} order by e.employee_code, a.proposed_at, a.id`, p.values)
  ).rows;
  return { fiscalYear: q.fiscalYear, items: items.map((a) => asSeen(grant, a)) };
}
