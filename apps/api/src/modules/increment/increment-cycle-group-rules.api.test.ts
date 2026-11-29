// Increment-cycle assignment by group rule (FR-091 "assign employees by approved company/group rules"; DF15; C4; I-95; migration
// 0335), through the real routes: rules are drafted by one HR user and activated by another; the cycle an employee follows on a
// date is their plan, else the winning group rule (lowest precedence), else the company default, and the API says which; rules
// and transfers take effect from their dates only; a review opening follows the same order. Dates are taken relative to the
// company business date so the fixtures stay valid as time passes. Synthetic data only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uniq } from '../../../../../db/tests/fixtures.js';
import type { PermissionKey } from '../access/baseline.js';
import { type Company, type Harness, startHarness, type TestActor } from '../../test/harness.js';

const SALARY_GRANTS: PermissionKey[] = ['salary.manage.salary', 'salary.read.salary'];
const REASON = 'Group review schedule (synthetic)';
/** The largest page an opening's case and exclusion lists serve (roster.ts OPENING_PAGE_MAX). */
const OPENING_PAGE = 200;

interface Rule {
  id: string;
  dimension: string;
  groupCode: string;
  cycleCode: string;
  precedence: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  state: string;
  proposedEndDate: string | null;
  version: number;
}

interface Explanation {
  employeeId: string;
  on: string;
  source: 'PLAN' | 'GROUP_RULE' | 'COMPANY_DEFAULT' | null;
  cycleCode: string | null;
  planId: string | null;
  ruleId: string | null;
  matchingRules: { id: string; dimension: string; groupCode: string; cycleCode: string; precedence: number; applied: boolean }[];
}

let h: Harness;
let A: Company;
let hr1: TestActor;
let hr2: TestActor;
let today: string;
/** Next calendar year: every review date in it is still ahead of the business date. */
let Y: number;
let plantCycleId: string;
let salesCycleId: string;
let annualCycleId: string;

const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** An assigned-only common-date cycle, drafted by hr1 and activated by hr2. */
async function activeCycle(code: string, dates: Record<string, { month: number; day: number }>): Promise<string> {
  const draft = await h.call(hr1, 'POST', '/v1/increment-cycles', {
    code,
    recurrenceBasis: 'COMMON_DATE',
    recurrenceUnit: 'YEAR',
    recurrenceInterval: 1,
    compensationBasis: 'MONTHLY_GROSS',
    excludeNotice: true,
    assignmentRule: 'ASSIGNED_ONLY',
    effectiveFrom: '2026-01-01',
    ...dates,
  });
  expect(draft.statusCode, draft.body).toBe(201);
  const activated = await h.call(hr2, 'POST', `/v1/increment-cycles/${draft.json().id}/activate`, { expectedVersion: draft.json().version });
  expect(activated.statusCode, activated.body).toBe(200);
  return draft.json().id as string;
}

const department = async () => (await h.one<{ id: string }>(`insert into department (company_id, code, name, active) values ($1, $2, $2, true) returning id`, [A.id, uniq('GD').toUpperCase()])).id;
const grade = async () => (await h.one<{ id: string }>(`insert into grade (company_id, code, name, active) values ($1, $2, $2, true) returning id`, [A.id, uniq('GG').toUpperCase()])).id;

/** A confirmed employee in the given department (and grade), joined two years before the review year, with a salary. */
async function staff(departmentId: string, gradeId?: string): Promise<string> {
  const joiningDate = `${Y - 2}-01-10`;
  const created = await h.call(hr1, 'POST', '/v1/employees', h.newEmployeeBody(A, { joiningDate, departmentId, ...(gradeId ? { gradeId } : {}) }));
  expect(created.statusCode, created.body).toBe(201);
  const id = created.json().id as string;
  await h.setStatus(A, id, 'ACTIVE_CONFIRMED');
  const salary = await h.call(hr1, 'POST', `/v1/employees/${id}/salary`, { effectiveFrom: joiningDate, monthlyGross: '50000', annualCtc: '600000', currency: 'INR' });
  expect(salary.statusCode, salary.body).toBe(201);
  return id;
}

const draftRule = (a: TestActor, body: Record<string, unknown>) => h.call(a, 'POST', '/v1/increment-cycle-rules', { reason: REASON, effectiveFrom: today, ...body });
const activate = (a: TestActor, rule: Rule) => h.call(a, 'POST', `/v1/increment-cycle-rules/${rule.id}/activate`, { expectedVersion: rule.version });

/** A rule drafted by hr1 and activated by hr2. */
async function activeRule(body: Record<string, unknown>): Promise<Rule> {
  const drafted = await draftRule(hr1, body);
  expect(drafted.statusCode, drafted.body).toBe(201);
  const activated = await activate(hr2, drafted.json() as Rule);
  expect(activated.statusCode, activated.body).toBe(200);
  return activated.json() as Rule;
}

async function explain(employeeId: string, on?: string): Promise<Explanation> {
  const res = await h.call(hr1, 'GET', `/v1/employees/${employeeId}/increment-cycle${on ? `?on=${on}` : ''}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Explanation;
}

/** The employees an opening of `cycleId` for year Y gave a case, and those it excluded (members of the cycle only). */
async function openReview(cycleId: string) {
  const job = await h.runBulkJob(hr1, `/v1/increment-cycles/${cycleId}/reviews`, { year: Y });
  const rows = async (list: 'cases' | 'exclusions') => {
    const res = await h.call(hr1, 'GET', `/v1/increment-review-openings/${job.id}/${list}?limit=${OPENING_PAGE}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().nextAfter).toBeNull();
    return (res.json().items as { employeeId: string }[]).map((x) => x.employeeId);
  };
  return { withCase: await rows('cases'), excluded: await rows('exclusions') };
}

beforeAll(async () => {
  h = await startHarness();
  A = await h.makeCompany();
  hr1 = await h.actor(A, 'HR_ADMINISTRATOR', { extra: SALARY_GRANTS });
  hr2 = await h.actor(A, 'HR_ADMINISTRATOR', { extra: SALARY_GRANTS });
  today = (await h.one<{ d: string }>(`select to_char(hrms_business_date($1, now()), 'YYYY-MM-DD') as d`, [A.id])).d;
  Y = Number(today.slice(0, 4)) + 1;
  plantCycleId = await activeCycle('PLANT', {
    effectiveDate: { month: 10, day: 1 },
    reviewOpens: { month: 7, day: 1 },
    rosterFreezes: { month: 7, day: 31 },
    decisionsDue: { month: 9, day: 15 },
    joiningCutoff: { month: 3, day: 31 },
  });
  salesCycleId = await activeCycle('SALES', {
    effectiveDate: { month: 7, day: 1 },
    reviewOpens: { month: 4, day: 1 },
    rosterFreezes: { month: 4, day: 30 },
    decisionsDue: { month: 6, day: 15 },
    joiningCutoff: { month: 12, day: 31 },
  });
  // The provisioned DF15 annual cycle is the company default.
  annualCycleId = ((await h.call(hr1, 'GET', '/v1/increment-cycles')).json().items as { id: string; code: string }[]).find((c) => c.code === 'ANNUAL')!.id;
});

afterAll(async () => {
  await h?.stop();
});

describe('FR-091 group rules for increment-cycle assignment (I-95)', () => {
  it('FR-091: a rule is drafted by one HR user and activated by another, and overlapping rules of a group or a precedence number are refused', async () => {
    const plantDepartment = await department();
    const someGrade = await grade();
    const body = { dimension: 'DEPARTMENT', groupId: plantDepartment, cycleId: plantCycleId, precedence: 10 };

    // Only a company-wide HR user with the cycle duty drafts one; the draft is checked.
    const filtered = await h.actor(A, 'HR_ADMINISTRATOR', { departmentFilter: A.dept });
    expect((await draftRule(filtered, body)).statusCode).toBe(403);
    expect((await draftRule(await h.actor(A, 'EMPLOYEE'), body)).statusCode).toBe(403);
    expect((await draftRule(hr1, { ...body, effectiveFrom: addDays(today, -1) })).json().error).toBe('RULE_VIOLATION');
    expect((await draftRule(hr1, { ...body, effectiveTo: today })).json().error).toBe('RULE_VIOLATION');
    expect((await draftRule(hr1, { ...body, groupId: randomUUID() })).json().error).toBe('UNKNOWN_GROUP');
    expect((await draftRule(hr1, { ...body, cycleId: randomUUID() })).statusCode).toBe(404);
    expect((await draftRule(hr1, { ...body, dimension: 'EMPLOYMENT_TYPE' })).statusCode).toBe(400);

    const drafted = await draftRule(hr1, body);
    expect(drafted.statusCode, drafted.body).toBe(201);
    const draft = drafted.json() as Rule;
    expect(draft).toMatchObject({ dimension: 'DEPARTMENT', cycleCode: 'PLANT', precedence: 10, effectiveFrom: today, effectiveTo: null, state: 'DRAFT' });

    // C4: never activated by its author.
    const self = await activate(hr1, draft);
    expect([self.statusCode, self.json().error]).toEqual([403, 'SELF_APPROVAL']);
    expect((await h.call(hr2, 'POST', `/v1/increment-cycle-rules/${draft.id}/activate`, { expectedVersion: draft.version + 1 })).json().error).toBe('STALE_VERSION');
    const activated = await activate(hr2, draft);
    expect(activated.statusCode, activated.body).toBe(200);
    expect(activated.json()).toMatchObject({ state: 'ACTIVE', activatedBy: hr2.user });
    expect((await activate(hr2, activated.json() as Rule)).json().error).toBe('INVALID_STATE');
    const audit = await h.one<{ actor_user_id: string }>(`select actor_user_id from audit_event where resource_code = 'increment_cycle_group_rule' and record_key = $1 and action = 'ACTIVATE'`, [draft.id]);
    expect(audit.actor_user_id).toBe(hr2.user);

    // One active rule per group and one per precedence number on any date, so at most one rule wins.
    const sameGroup = (await draftRule(hr1, { ...body, cycleId: salesCycleId, precedence: 11, effectiveFrom: addDays(today, 30) })).json() as Rule;
    expect((await activate(hr2, sameGroup)).json()).toMatchObject({ error: 'GROUP_RULE_OVERLAP', details: { ruleId: draft.id } });
    const samePrecedence = (await draftRule(hr1, { dimension: 'GRADE', groupId: someGrade, cycleId: salesCycleId, precedence: 10 })).json() as Rule;
    expect((await activate(hr2, samePrecedence)).json()).toMatchObject({ error: 'PRECEDENCE_TAKEN', details: { ruleId: draft.id } });
    const cancelled = await h.call(hr1, 'POST', `/v1/increment-cycle-rules/${samePrecedence.id}/cancel`, { expectedVersion: samePrecedence.version });
    expect(cancelled.json()).toMatchObject({ state: 'CANCELLED' });
    expect((await activate(hr2, cancelled.json() as Rule)).json().error).toBe('INVALID_STATE');

    // The database holds the same rules for any writer (0335).
    await expect(h.db.query(`update increment_cycle_group_rule set precedence = 99 where id = $1`, [draft.id])).rejects.toMatchObject({ code: '23514' });
    await expect(h.db.query(`update increment_cycle_group_rule set effective_to = $2 where id = $1`, [draft.id, addDays(today, 5)])).rejects.toMatchObject({ code: '23514' });
    await expect(h.db.query(`update increment_cycle_group_rule set state = 'ACTIVE', activated_by = $2, activated_at = now() where id = $1`, [sameGroup.id, hr2.user])).rejects.toMatchObject({ code: '23P01' });
    await expect(h.db.query(`delete from increment_cycle_group_rule where id = $1`, [draft.id])).rejects.toMatchObject({ code: '23514' });
    const list = (await h.call(hr1, 'GET', '/v1/increment-cycle-rules')).json() as { items: Rule[]; groups: { dimension: string; id: string }[] };
    expect(list.items.map((r) => [r.id, r.state])).toEqual(expect.arrayContaining([[draft.id, 'ACTIVE'], [sameGroup.id, 'DRAFT'], [samePrecedence.id, 'CANCELLED']]));
    expect(list.groups).toEqual(expect.arrayContaining([expect.objectContaining({ dimension: 'DEPARTMENT', id: plantDepartment }), expect.objectContaining({ dimension: 'GRADE', id: someGrade })]));
  });

  it('FR-091: the cycle on a date is the individual plan, else the winning group rule, else the company default, and the API says which', async () => {
    const plantDepartment = await department();
    const salesGrade = await grade();
    const departmentRule = await activeRule({ dimension: 'DEPARTMENT', groupId: plantDepartment, cycleId: plantCycleId, precedence: 20 });
    const gradeRule = await activeRule({ dimension: 'GRADE', groupId: salesGrade, cycleId: salesCycleId, precedence: 5 });
    const both = await staff(plantDepartment, salesGrade);
    const departmentOnly = await staff(plantDepartment);
    const neither = await staff(await department());

    // Both rules match; the lower precedence number wins, and both are listed.
    expect(await explain(both)).toMatchObject({
      source: 'GROUP_RULE',
      cycleCode: 'SALES',
      ruleId: gradeRule.id,
      planId: null,
      matchingRules: [
        { id: gradeRule.id, dimension: 'GRADE', cycleCode: 'SALES', precedence: 5, applied: true },
        { id: departmentRule.id, dimension: 'DEPARTMENT', cycleCode: 'PLANT', precedence: 20, applied: false },
      ],
    });
    expect(await explain(departmentOnly)).toMatchObject({ source: 'GROUP_RULE', cycleCode: 'PLANT', ruleId: departmentRule.id });
    expect(await explain(neither)).toMatchObject({ source: 'COMPANY_DEFAULT', cycleCode: 'ANNUAL', ruleId: null, matchingRules: [] });
    const plan = (await h.call(hr1, 'GET', `/v1/employees/${both}/increment-plan`)).json();
    expect(plan).toMatchObject({ cycleCode: 'SALES', assignment: 'GROUP_RULE', groupRuleId: gradeRule.id });

    // The rule's cycle is already the employee's: an individual assignment to it changes nothing.
    const same = await h.call(hr1, 'POST', `/v1/employees/${departmentOnly}/increment-plan/changes`, { kind: 'ASSIGN_CYCLE', cycleId: plantCycleId, effectiveFrom: today, reason: REASON });
    expect([same.statusCode, same.json().error, same.json().message]).toEqual([422, 'NO_CHANGE', 'The employee already follows this cycle by a group rule']);

    // An individual assignment beats every rule; the rules stay listed, none applied.
    const proposed = await h.call(hr1, 'POST', `/v1/employees/${both}/increment-plan/changes`, { kind: 'ASSIGN_CYCLE', cycleId: annualCycleId, effectiveFrom: today, reason: REASON });
    expect(proposed.statusCode, proposed.body).toBe(201);
    const decided = await h.call(hr2, 'POST', `/v1/increment-plan-changes/${proposed.json().changeId}/decision`, { decision: 'APPROVE', reason: 'Checked (synthetic)' });
    expect(decided.statusCode, decided.body).toBe(200);
    const pinned = await explain(both);
    expect(pinned).toMatchObject({ source: 'PLAN', cycleCode: 'ANNUAL', planId: decided.json().planId, ruleId: null });
    expect(pinned.matchingRules.map((r) => [r.id, r.applied])).toEqual([
      [gradeRule.id, false],
      [departmentRule.id, false],
    ]);
  });

  it('FR-091: rules are dated: a transfer and a confirmed end change the cycle from their dates only, and an end is confirmed by someone else', async () => {
    const plantDepartment = await department();
    const otherDepartment = await department();
    const rule = await activeRule({ dimension: 'DEPARTMENT', groupId: plantDepartment, cycleId: plantCycleId, precedence: 30 });
    const mover = await staff(otherDepartment);
    const transferOn = addDays(today, 30);
    const transferred = await h.call(hr1, 'POST', `/v1/employees/${mover}/assignment`, { departmentId: plantDepartment, locationId: A.loc, designationId: A.desig, effectiveFrom: transferOn });
    expect(transferred.statusCode, transferred.body).toBe(200);

    expect(await explain(mover, addDays(transferOn, -1))).toMatchObject({ source: 'COMPANY_DEFAULT', cycleCode: 'ANNUAL' });
    expect(await explain(mover, transferOn)).toMatchObject({ source: 'GROUP_RULE', cycleCode: 'PLANT', ruleId: rule.id });

    // Ending the rule: proposed by one user, confirmed by another, never on a past date, only ever earlier.
    const endOn = addDays(transferOn, 10);
    const endUrl = `/v1/increment-cycle-rules/${rule.id}/end`;
    expect((await h.call(hr1, 'POST', endUrl, { effectiveTo: addDays(today, -1), reason: REASON, expectedVersion: rule.version })).json().error).toBe('RULE_VIOLATION');
    const proposed = await h.call(hr1, 'POST', endUrl, { effectiveTo: endOn, reason: 'The plant moves to the annual cycle (synthetic)', expectedVersion: rule.version });
    expect(proposed.json()).toMatchObject({ state: 'ACTIVE', effectiveTo: null, proposedEndDate: endOn });
    const confirmUrl = `/v1/increment-cycle-rules/${rule.id}/confirm-end`;
    const self = await h.call(hr1, 'POST', confirmUrl, { expectedVersion: proposed.json().version });
    expect([self.statusCode, self.json().error]).toEqual([403, 'SELF_APPROVAL']);
    const confirmed = await h.call(hr2, 'POST', confirmUrl, { expectedVersion: proposed.json().version });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json()).toMatchObject({ state: 'ACTIVE', effectiveTo: endOn, proposedEndDate: null });
    expect((await h.call(hr1, 'POST', endUrl, { effectiveTo: addDays(endOn, 5), reason: REASON, expectedVersion: confirmed.json().version })).json().error).toBe('RULE_VIOLATION');
    await expect(h.db.query(`update increment_cycle_group_rule set effective_to = null where id = $1`, [rule.id])).rejects.toMatchObject({ code: '23514' });

    expect(await explain(mover, addDays(endOn, -1))).toMatchObject({ source: 'GROUP_RULE', cycleCode: 'PLANT' });
    expect(await explain(mover, endOn)).toMatchObject({ source: 'COMPANY_DEFAULT', cycleCode: 'ANNUAL', matchingRules: [] });
    // The group may follow another cycle from the end date: the periods no longer overlap.
    const next = await activeRule({ dimension: 'DEPARTMENT', groupId: plantDepartment, cycleId: salesCycleId, precedence: 31, effectiveFrom: endOn });
    expect(await explain(mover, endOn)).toMatchObject({ source: 'GROUP_RULE', cycleCode: 'SALES', ruleId: next.id });
  });

  it('FR-091: a review opening takes a group-rule employee into the rule cycle and out of the company default, then records their plan', async () => {
    const plantDepartment = await department();
    await activeRule({ dimension: 'DEPARTMENT', groupId: plantDepartment, cycleId: plantCycleId, precedence: 40 });
    const plantWorker = await staff(plantDepartment);
    const officeWorker = await staff(await department());

    const annual = await openReview(annualCycleId);
    expect(annual.withCase).toContain(officeWorker);
    expect([...annual.withCase, ...annual.excluded]).not.toContain(plantWorker);

    const plant = await openReview(plantCycleId);
    expect(plant.withCase).toContain(plantWorker);
    expect([...plant.withCase, ...plant.excluded]).not.toContain(officeWorker);

    // Reviewed under the rule, the employee now has a plan in its cycle; a later transfer does not move that review silently.
    expect(await explain(plantWorker)).toMatchObject({ source: 'PLAN', cycleCode: 'PLANT' });
    const later = addDays(today, 20);
    const transferred = await h.call(hr1, 'POST', `/v1/employees/${plantWorker}/assignment`, { departmentId: A.dept, locationId: A.loc, designationId: A.desig, effectiveFrom: later });
    expect(transferred.statusCode, transferred.body).toBe(200);
    expect(await explain(plantWorker, later)).toMatchObject({ source: 'PLAN', cycleCode: 'PLANT', matchingRules: [] });
  });
});
