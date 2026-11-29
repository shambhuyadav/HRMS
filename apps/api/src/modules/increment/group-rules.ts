// Increment-cycle assignment by group rule (FR-091 "assign employees by approved company/group rules"; DF15; C4; migration 0335).
// Decided under owner delegation, 6 Nov 2026 (gap fixes of 29 Nov 2026; docs/03 I-95, answering I-40 item 5).
//
// A rule puts the employees of one department, grade or location on one cycle code from a date. Those three are the dimensions
// because each is dated on the employee's employment assignment, so the cycle of any date can be explained; employment type is
// left out (the employee record holds only its current value). The cycle an employee follows on a date is decided in this order:
//   1. the employee's own plan revision in force (an approved individual assignment, or the plan a review opening recorded);
//   2. else the matching active group rule with the lowest precedence number (two active rules never share a number over
//      overlapping periods, and a group never has two, so at most one rule wins);
//   3. else the company-default cycle (schedule.ts companyDefaultOn).
// A rule places only employees without a plan on the date, where the company default did before; the review opening then records
// their plan as it does for the company default (roster.ts), so a later transfer never moves an enrolled employee's review
// silently: that is an individual assignment, with its own checks (plans.ts).
//
// Rules are company configuration, managed like cycle revisions (cycles.ts): an HR user with the cycle duty in an unrestricted
// company-scope assignment drafts one; a different user with the activation duty activates it. A rule never changes: a draft is
// cancelled and drafted again, and an active rule is ended by a proposed end date that someone else confirms. Rules start, and
// ends take effect, today or later, so the cycle of a past date never changes.
import { writeAudit } from '../../audit/audit.js';
import type { Queryable } from '../../db/queryable.js';
import { HttpError, notFound } from '../../http/errors.js';
import { reassertAccess } from '../../http/guard.js';
import { type AccessGrant, canAccessEmployee } from '../access/authorize.js';
import { isDate, requireCompanyScope } from './cycles.js';
import { companyDefaultOn } from './schedule.js';

export type GroupDimension = 'DEPARTMENT' | 'GRADE' | 'LOCATION';
export const GROUP_DIMENSIONS: readonly GroupDimension[] = ['DEPARTMENT', 'GRADE', 'LOCATION'];

/** The rule column and the master table of each dimension. */
const GROUP_SOURCE: Readonly<Record<GroupDimension, { column: 'department_id' | 'grade_id' | 'location_id'; table: 'department' | 'grade' | 'location' }>> = {
  DEPARTMENT: { column: 'department_id', table: 'department' },
  GRADE: { column: 'grade_id', table: 'grade' },
  LOCATION: { column: 'location_id', table: 'location' },
};

/**
 * The active group rules in force on `day` that match employee `employee` through their employment assignment that day, the
 * winning rule first (lowest precedence). SQL expressions are passed in, so the review opening (roster.ts) can use it per row.
 * Columns: id, cycle_code, precedence.
 */
export const GROUP_RULES_ON = (company: string, employee: string, day: string) => `
  select r.id, r.cycle_code, r.precedence
    from increment_cycle_group_rule r
    join employment_assignment ea on ea.company_id = r.company_id and ea.employee_id = ${employee}
         and ea.effective_from <= ${day} and (ea.effective_to is null or ea.effective_to > ${day})
   where r.company_id = ${company} and r.state = 'ACTIVE'
     and r.effective_from <= ${day} and (r.effective_to is null or r.effective_to > ${day})
     and case r.dimension
           when 'DEPARTMENT' then r.department_id = ea.department_id
           when 'GRADE' then r.grade_id = ea.grade_id
           else r.location_id = ea.location_id
         end
   order by r.precedence`;

/** The cycle an employee without a plan follows on a date: a group rule's, else the company default's. */
export interface RuleCycle {
  /** The revision of the code in force that day, if any. */
  cycleId: string | null;
  code: string;
  source: 'GROUP_RULE' | 'COMPANY_DEFAULT';
  ruleId: string | null;
}

export async function ruleCycleOn(db: Queryable, companyId: string, employeeId: string, day: string): Promise<RuleCycle | undefined> {
  const rule = (
    await db.query<{ id: string; cycle_code: string; cycle_id: string | null }>(
      `select m.id, m.cycle_code,
              (select y.id from increment_cycle y
                where y.company_id = $1 and y.code = m.cycle_code and y.active
                  and y.effective_from <= $3::date and (y.effective_to is null or y.effective_to > $3::date)) as cycle_id
         from (${GROUP_RULES_ON('$1::uuid', '$2::uuid', '$3::date')} limit 1) m`,
      [companyId, employeeId, day],
    )
  ).rows[0];
  if (rule) return { cycleId: rule.cycle_id, code: rule.cycle_code, source: 'GROUP_RULE', ruleId: rule.id };
  const fallback = await companyDefaultOn(db, companyId, day);
  return fallback ? { cycleId: fallback.id, code: fallback.code, source: 'COMPANY_DEFAULT', ruleId: null } : undefined;
}

const RULE_COLUMNS = `r.id, r.dimension, coalesce(r.department_id, r.grade_id, r.location_id) as "groupId",
  coalesce(d.code, g.code, l.code) as "groupCode", coalesce(d.name, g.name, l.name) as "groupName",
  r.cycle_id as "cycleId", r.cycle_code as "cycleCode", r.precedence,
  to_char(r.effective_from, 'YYYY-MM-DD') as "effectiveFrom", to_char(r.effective_to, 'YYYY-MM-DD') as "effectiveTo",
  r.state, r.reason, r.created_by as "createdBy", r.activated_by as "activatedBy", r.activated_at as "activatedAt",
  to_char(r.proposed_end_date, 'YYYY-MM-DD') as "proposedEndDate", r.end_proposed_by as "endProposedBy", r.end_reason as "endReason", r.version`;

const RULE_FROM = `from increment_cycle_group_rule r
  left join department d on d.company_id = r.company_id and d.id = r.department_id
  left join grade g on g.company_id = r.company_id and g.id = r.grade_id
  left join location l on l.company_id = r.company_id and l.id = r.location_id`;

export interface GroupRuleView {
  id: string;
  dimension: GroupDimension;
  groupId: string;
  groupCode: string;
  groupName: string;
  cycleId: string;
  cycleCode: string;
  precedence: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  state: 'DRAFT' | 'ACTIVE' | 'CANCELLED';
  reason: string;
  createdBy: string;
  activatedBy: string | null;
  activatedAt: Date | null;
  proposedEndDate: string | null;
  endProposedBy: string | null;
  endReason: string | null;
  version: number;
}

async function loadRule(db: Queryable, companyId: string, id: string, lock = false): Promise<GroupRuleView | undefined> {
  return (await db.query<GroupRuleView>(`select ${RULE_COLUMNS} ${RULE_FROM} where r.company_id = $1 and r.id = $2${lock ? ' for update of r' : ''}`, [companyId, id])).rows[0];
}

/** Serialises changes to the company's rules, so two activations never pass each other's overlap checks; taken before any row lock. */
async function lockCompanyRules(tx: Queryable, companyId: string): Promise<void> {
  await tx.query(`select pg_advisory_xact_lock(hashtextextended('increment-cycle-group-rules:' || $1, 0))`, [companyId]);
}

async function lockRule(tx: Queryable, grant: AccessGrant, id: string, expectedVersion: number): Promise<GroupRuleView> {
  await lockCompanyRules(tx, grant.companyId);
  const rule = await loadRule(tx, grant.companyId, id, true);
  if (!rule) throw notFound();
  if (rule.version !== expectedVersion) throw new HttpError(409, 'STALE_VERSION', 'The record changed; reload and retry');
  return rule;
}

async function audit(tx: Queryable, grant: AccessGrant, action: string, after: GroupRuleView, before?: GroupRuleView, reason?: string) {
  const facts = (r: GroupRuleView) => ({
    dimension: r.dimension,
    groupCode: r.groupCode,
    cycleCode: r.cycleCode,
    precedence: r.precedence,
    effectiveFrom: r.effectiveFrom,
    effectiveTo: r.effectiveTo,
    state: r.state,
    proposedEndDate: r.proposedEndDate,
  });
  await writeAudit(tx, {
    companyId: grant.companyId,
    resource: 'increment_cycle_group_rule',
    recordKey: after.id,
    actorUserId: grant.userId,
    actingAssignmentId: grant.assignmentId,
    action,
    priorVersion: before?.version ?? null,
    newVersion: after.version,
    before: before ? { operational: facts(before) } : null,
    after: { operational: facts(after) },
    reason: reason ?? null,
  });
}

const startPassed = () => new HttpError(422, 'RULE_VIOLATION', 'A rule starts today or later; draft it again with a later start date');

/** The company's rules, newest first, with the departments, grades and locations a rule may name (active ones). */
export async function listGroupRules(db: Queryable, grant: AccessGrant) {
  requireCompanyScope(grant);
  const items = (
    await db.query<GroupRuleView & { ownDraft: boolean; ownEndProposal: boolean }>(
      `select ${RULE_COLUMNS}, r.created_by = $2::uuid as "ownDraft", coalesce(r.end_proposed_by = $2::uuid, false) as "ownEndProposal"
         ${RULE_FROM} where r.company_id = $1 order by r.created_at desc, r.id`,
      [grant.companyId, grant.userId],
    )
  ).rows;
  const groups = (
    await db.query<{ dimension: GroupDimension; id: string; code: string; name: string }>(
      `select 'DEPARTMENT' as dimension, id, code, name from department where company_id = $1 and active
       union all select 'GRADE', id, code, name from grade where company_id = $1 and active
       union all select 'LOCATION', id, code, name from location where company_id = $1 and active
       order by dimension, code`,
      [grant.companyId],
    )
  ).rows;
  return { items, groups };
}

export interface GroupRuleInput {
  dimension: GroupDimension;
  groupId: string;
  /** Any revision of the cycle the group follows. */
  cycleId: string;
  precedence: number;
  effectiveFrom: string;
  effectiveTo?: string | undefined;
  reason: string;
}

/** Drafts a rule; nothing follows it until another user activates it. */
export async function createGroupRule(tx: Queryable, grant: AccessGrant, input: GroupRuleInput) {
  requireCompanyScope(grant);
  if (!isDate(input.effectiveFrom) || (input.effectiveTo !== undefined && !isDate(input.effectiveTo))) throw new HttpError(400, 'INVALID_VALUE', 'A date or time value is invalid');
  if (input.effectiveFrom < grant.businessDate) throw startPassed();
  if (input.effectiveTo !== undefined && input.effectiveTo <= input.effectiveFrom) throw new HttpError(422, 'RULE_VIOLATION', 'A rule ends after it starts');
  const source = GROUP_SOURCE[input.dimension];
  const group = await tx.query(`select 1 from ${source.table} where company_id = $1 and id = $2 and active`, [grant.companyId, input.groupId]);
  if ((group.rowCount ?? 0) === 0) throw new HttpError(422, 'UNKNOWN_GROUP', `No active ${source.table} of this company has that id`, { field: 'groupId' });
  const cycleCode = (await tx.query<{ code: string }>(`select code from increment_cycle where company_id = $1 and id = $2`, [grant.companyId, input.cycleId])).rows[0]?.code;
  if (!cycleCode) throw notFound();
  await lockCompanyRules(tx, grant.companyId);
  const id = (
    await tx.query<{ id: string }>(
      `insert into increment_cycle_group_rule (company_id, dimension, ${source.column}, cycle_id, cycle_code, precedence, effective_from, effective_to, reason, state, created_by, updated_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'DRAFT', $10, $10) returning id`,
      [grant.companyId, input.dimension, input.groupId, input.cycleId, cycleCode, input.precedence, input.effectiveFrom, input.effectiveTo ?? null, input.reason.trim(), grant.userId],
    )
  ).rows[0]!.id;
  const rule = (await loadRule(tx, grant.companyId, id))!;
  await audit(tx, grant, 'CREATE', rule, undefined, rule.reason);
  return rule;
}

export async function cancelGroupRule(tx: Queryable, grant: AccessGrant, id: string, expectedVersion: number) {
  requireCompanyScope(grant);
  const before = await lockRule(tx, grant, id, expectedVersion);
  if (before.state !== 'DRAFT') throw new HttpError(409, 'INVALID_STATE', 'Only a draft rule can be cancelled; an active rule is ended');
  await tx.query(`update increment_cycle_group_rule set state = 'CANCELLED', updated_by = $3 where company_id = $1 and id = $2`, [grant.companyId, id, grant.userId]);
  const rule = (await loadRule(tx, grant.companyId, id))!;
  await audit(tx, grant, 'CANCEL', rule, before);
  return rule;
}

/**
 * Independent activation (C4): never by the rule's author; the activation duty is re-checked after the locks (I-25). The rule
 * starts today or later, on a date a revision of its cycle is in force, and overlaps no active rule of the same group or of the
 * same precedence number (FR-091 "at most one applicable primary plan per effective instant").
 */
export async function activateGroupRule(tx: Queryable, grant: AccessGrant, id: string, expectedVersion: number) {
  requireCompanyScope(grant);
  const before = await lockRule(tx, grant, id, expectedVersion);
  await reassertAccess(tx, grant, 'increment_cycle', 'activate', ['operational']);
  if (before.state !== 'DRAFT') throw new HttpError(409, 'INVALID_STATE', 'Only a draft rule can be activated');
  if (before.createdBy === grant.userId) throw new HttpError(403, 'SELF_APPROVAL', 'A rule cannot be activated by its author');
  if (before.effectiveFrom < grant.businessDate) throw startPassed();
  const inForce = await tx.query(
    `select 1 from increment_cycle where company_id = $1 and code = $2 and active and effective_from <= $3::date and (effective_to is null or effective_to > $3::date)`,
    [grant.companyId, before.cycleCode, before.effectiveFrom],
  );
  if ((inForce.rowCount ?? 0) === 0) throw new HttpError(422, 'CYCLE_NOT_EFFECTIVE', 'No activated revision of this cycle is in force on the rule start date');
  const overlapping = (condition: string, value: unknown[]) =>
    tx.query<{ id: string }>(
      `select id from increment_cycle_group_rule
        where company_id = $1 and state = 'ACTIVE' and daterange(effective_from, effective_to, '[)') && daterange($2::date, $3::date, '[)') and ${condition}
        order by effective_from limit 1`,
      [grant.companyId, before.effectiveFrom, before.effectiveTo, ...value],
    );
  const sameGroup = (await overlapping(`dimension = $4 and coalesce(department_id, grade_id, location_id) = $5`, [before.dimension, before.groupId])).rows[0];
  if (sameGroup) throw new HttpError(409, 'GROUP_RULE_OVERLAP', 'An active rule of this group covers part of the same period; end it first', { ruleId: sameGroup.id });
  const samePrecedence = (await overlapping(`precedence = $4`, [before.precedence])).rows[0];
  if (samePrecedence) {
    throw new HttpError(409, 'PRECEDENCE_TAKEN', 'An active rule with the same precedence number covers part of the same period; choose another number', { ruleId: samePrecedence.id });
  }
  await tx.query(`update increment_cycle_group_rule set state = 'ACTIVE', activated_by = $3, activated_at = now(), updated_by = $3 where company_id = $1 and id = $2`, [grant.companyId, id, grant.userId]);
  const rule = (await loadRule(tx, grant.companyId, id))!;
  await audit(tx, grant, 'ACTIVATE', rule, before);
  return rule;
}

/** The first day an active rule may stop applying: today or later, not before it starts, and earlier than any end it has. */
function checkEndDate(rule: GroupRuleView, effectiveTo: string, today: string): void {
  if (!isDate(effectiveTo)) throw new HttpError(400, 'INVALID_VALUE', 'A date or time value is invalid');
  if (effectiveTo < today) throw new HttpError(422, 'RULE_VIOLATION', 'A rule stops applying today or later, never on a past date');
  if (effectiveTo < rule.effectiveFrom) throw new HttpError(422, 'RULE_VIOLATION', `The rule starts on ${rule.effectiveFrom}; it cannot end before it`);
  if (rule.effectiveTo !== null && effectiveTo >= rule.effectiveTo) throw new HttpError(422, 'RULE_VIOLATION', `The rule already ends on ${rule.effectiveTo}; an end only moves earlier`);
}

/** Proposes the first day the active rule no longer applies; another user confirms it. A new proposal replaces a pending one. */
export async function proposeGroupRuleEnd(tx: Queryable, grant: AccessGrant, id: string, input: { effectiveTo: string; reason: string; expectedVersion: number }) {
  requireCompanyScope(grant);
  const before = await lockRule(tx, grant, id, input.expectedVersion);
  if (before.state !== 'ACTIVE') throw new HttpError(409, 'INVALID_STATE', 'Only an active rule is ended; a draft is cancelled');
  checkEndDate(before, input.effectiveTo, grant.businessDate);
  await tx.query(
    `update increment_cycle_group_rule set proposed_end_date = $3, end_proposed_by = $4, end_reason = $5, updated_by = $4 where company_id = $1 and id = $2`,
    [grant.companyId, id, input.effectiveTo, grant.userId, input.reason.trim()],
  );
  const rule = (await loadRule(tx, grant.companyId, id))!;
  await audit(tx, grant, 'PROPOSE_END', rule, before, input.reason.trim());
  return rule;
}

/** Confirms a pending end (C4: never by whoever proposed it); the date is checked again, since a day may have passed. */
export async function confirmGroupRuleEnd(tx: Queryable, grant: AccessGrant, id: string, expectedVersion: number) {
  requireCompanyScope(grant);
  const before = await lockRule(tx, grant, id, expectedVersion);
  await reassertAccess(tx, grant, 'increment_cycle', 'activate', ['operational']);
  if (before.state !== 'ACTIVE' || before.proposedEndDate === null) throw new HttpError(409, 'INVALID_STATE', 'This rule has no end waiting for confirmation');
  if (before.endProposedBy === grant.userId) throw new HttpError(403, 'SELF_APPROVAL', 'An end cannot be confirmed by the user who proposed it');
  checkEndDate(before, before.proposedEndDate, grant.businessDate);
  await tx.query(
    `update increment_cycle_group_rule set effective_to = proposed_end_date, proposed_end_date = null, end_proposed_by = null, end_reason = null, updated_by = $3
      where company_id = $1 and id = $2`,
    [grant.companyId, id, grant.userId],
  );
  const rule = (await loadRule(tx, grant.companyId, id))!;
  await audit(tx, grant, 'END', rule, before, before.endReason ?? undefined);
  return rule;
}

/**
 * Which cycle the employee follows on `day`, and why (FR-091; I-95): the plan revision in force, else the winning group rule, else
 * the company default. Every active rule matching the employee that day is listed in precedence order, the one applied marked.
 */
export async function explainCycleOn(db: Queryable, grant: AccessGrant, employeeId: string, day: string) {
  if (!(await canAccessEmployee(db, grant, employeeId))) throw notFound();
  const plan = (
    await db.query<{ id: string; code: string; cycle_id: string }>(
      `select p.id, c.code, p.cycle_id from employee_increment_plan p join increment_cycle c on c.company_id = p.company_id and c.id = p.cycle_id
        where p.company_id = $1 and p.employee_id = $2 and p.superseded_at is null
          and p.effective_from <= $3::date and (p.effective_to is null or p.effective_to > $3::date)`,
      [grant.companyId, employeeId, day],
    )
  ).rows[0];
  const matching = (
    await db.query<GroupRuleView>(
      `select ${RULE_COLUMNS} ${RULE_FROM}
        where r.company_id = $1 and r.id in (select m.id from (${GROUP_RULES_ON('$1::uuid', '$2::uuid', '$3::date')}) m)
        order by r.precedence`,
      [grant.companyId, employeeId, day],
    )
  ).rows;
  const fallback = await companyDefaultOn(db, grant.companyId, day);
  const winning = plan ? undefined : matching[0];
  let source: 'PLAN' | 'GROUP_RULE' | 'COMPANY_DEFAULT' | null = null;
  let cycleCode: string | null = null;
  if (plan) {
    source = 'PLAN';
    cycleCode = plan.code;
  } else if (winning) {
    source = 'GROUP_RULE';
    cycleCode = winning.cycleCode;
  } else if (fallback) {
    source = 'COMPANY_DEFAULT';
    cycleCode = fallback.code;
  }
  return {
    employeeId,
    on: day,
    source,
    cycleCode,
    planId: plan?.id ?? null,
    ruleId: winning?.id ?? null,
    matchingRules: matching.map((r) => ({
      id: r.id,
      dimension: r.dimension,
      groupCode: r.groupCode,
      groupName: r.groupName,
      cycleCode: r.cycleCode,
      precedence: r.precedence,
      effectiveFrom: r.effectiveFrom,
      effectiveTo: r.effectiveTo,
      applied: r.id === winning?.id,
    })),
  };
}
