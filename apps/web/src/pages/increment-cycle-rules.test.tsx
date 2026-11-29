// Increment-cycle assignment rules on the increments screen (FR-091; I-95; C4), jsdom: the rules with their group, cycle,
// precedence and dates; Activate and Confirm end only for another user holding the activation duty; the exact bodies sent; the
// precedence checked before sending; server refusals shown; which cycle an employee follows on a date, and why; and no section for a
// role that is not company-wide. Synthetic data only.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IncrementsPage } from './increments';

const session = vi.hoisted(() => ({ permissions: [] as string[], scopeKind: 'COMPANY' }));
vi.mock('../session', () => ({
  useSession: () => ({
    stored: { token: 'tkn', companies: [], companyId: 'company-1', assignmentId: 'assignment-1' },
    me: {
      accountKey: 'syn.user',
      companyName: 'Synthetic Co',
      roleCode: 'HR_ADMINISTRATOR',
      roleName: 'HR Administrator',
      scopeKind: session.scopeKind,
      employeeId: null,
      displayName: 'Synthetic User',
    },
    can: (permission: string) => session.permissions.includes(permission),
  }),
}));

const CYCLE_MANAGE = 'increment_cycle.manage.operational';
const CYCLE_ACTIVATE = 'increment_cycle.activate.operational';
const READ_OPERATIONAL = 'increment.read.operational';
const LIST_EMPLOYEES = 'employee.list.operational';

const C_ANNUAL_OLD = '10000000-0000-4000-8000-000000000001';
const C_ANNUAL = '10000000-0000-4000-8000-000000000002';
const C_PLANT = '10000000-0000-4000-8000-000000000003';
const C_SALES = '10000000-0000-4000-8000-000000000004';
const D_PLANT = '20000000-0000-4000-8000-000000000001';
const G_STAFF = '20000000-0000-4000-8000-000000000002';
const L_NORTH = '20000000-0000-4000-8000-000000000003';
const R_MINE = '30000000-0000-4000-8000-000000000001';
const R_OTHER = '30000000-0000-4000-8000-000000000002';
const R_ACTIVE = '30000000-0000-4000-8000-000000000003';
const E_ASHA = '40000000-0000-4000-8000-000000000001';

const CYCLES = [
  { id: C_ANNUAL_OLD, code: 'ANNUAL', revision: 1, recurrenceBasis: 'COMMON_DATE', compensationBasis: 'MONTHLY_GROSS', active: false, version: 2 },
  { id: C_ANNUAL, code: 'ANNUAL', revision: 2, recurrenceBasis: 'COMMON_DATE', compensationBasis: 'MONTHLY_GROSS', active: true, version: 1 },
  { id: C_PLANT, code: 'PLANT', revision: 1, recurrenceBasis: 'COMMON_DATE', compensationBasis: 'MONTHLY_GROSS', active: true, version: 1 },
  { id: C_SALES, code: 'SALES', revision: 1, recurrenceBasis: 'COMMON_DATE', compensationBasis: 'MONTHLY_GROSS', active: true, version: 1 },
];

const rule = (over: Record<string, unknown>) => ({
  dimension: 'DEPARTMENT',
  groupId: D_PLANT,
  groupCode: 'D-PLANT',
  groupName: 'Plant',
  cycleId: C_PLANT,
  cycleCode: 'PLANT',
  precedence: 20,
  effectiveFrom: '2026-12-01',
  effectiveTo: null,
  state: 'DRAFT',
  reason: 'Plant reviews in October (synthetic)',
  proposedEndDate: null,
  endReason: null,
  ownDraft: false,
  ownEndProposal: false,
  version: 1,
  ...over,
});

const RULES = {
  items: [
    rule({ id: R_MINE, ownDraft: true }),
    rule({ id: R_OTHER, dimension: 'GRADE', groupId: G_STAFF, groupCode: 'G-STAFF', groupName: 'Staff', cycleId: C_SALES, cycleCode: 'SALES', precedence: 5 }),
    rule({ id: R_ACTIVE, dimension: 'LOCATION', groupId: L_NORTH, groupCode: 'L-NORTH', groupName: 'North', precedence: 30, effectiveFrom: '2026-11-01', state: 'ACTIVE', proposedEndDate: '2027-01-01', endReason: 'Merged (synthetic)', version: 3 }),
  ],
  groups: [
    { dimension: 'DEPARTMENT', id: D_PLANT, code: 'D-PLANT', name: 'Plant' },
    { dimension: 'GRADE', id: G_STAFF, code: 'G-STAFF', name: 'Staff' },
    { dimension: 'LOCATION', id: L_NORTH, code: 'L-NORTH', name: 'North' },
  ],
};

interface Call {
  method: string;
  path: string;
  params: URLSearchParams;
  body: unknown;
}
type Reply = [status: number, body: unknown];

let calls: Call[] = [];
const callsTo = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

/** A fetch stub over synthetic data: "METHOD /path" routes; every request is recorded. */
function serve(routes: Record<string, Reply> = {}) {
  const all: Record<string, Reply> = {
    'GET /v1/increment-cycles': [200, { items: CYCLES }],
    'GET /v1/increment-cycle-rules': [200, RULES],
    'GET /v1/increment-cases': [200, { items: [] }],
    'GET /v1/employees': [200, { items: [{ id: E_ASHA, employeeCode: 'SYN-301', displayName: 'Asha Synthetic', status: 'ACTIVE_CONFIRMED' }], total: 1, page: 1, pageSize: 25 }],
    ...routes,
  };
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://hrms.test');
      const call: Call = { method: init?.method ?? 'GET', path: url.pathname, params: url.searchParams, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const [status, body] = all[`${call.method} ${call.path}`] ?? [404, { error: 'NOT_FOUND', message: `No mock for ${call.method} ${call.path}` }];
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
}

function renderPage(permissions: string[], scopeKind = 'COMPANY') {
  session.permissions = permissions;
  session.scopeKind = scopeKind;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/increments']}>
        <IncrementsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const rulesSection = async () => (await screen.findByRole('heading', { level: 2, name: 'Cycle assignment rules' })).closest('section') as HTMLElement;
const rowOf = (table: HTMLElement, group: string) => within(table).getByText(group).closest('tr') as HTMLElement;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  session.permissions = [];
  session.scopeKind = 'COMPANY';
});

describe('increment-cycle assignment rules (FR-091, I-95)', () => {
  it('FR-091: lists each rule with its group, cycle, precedence and dates, and offers Activate and Confirm end only to another user with the activation duty', async () => {
    serve({ [`POST /v1/increment-cycle-rules/${R_OTHER}/activate`]: [200, { ...RULES.items[1], state: 'ACTIVE', version: 2 }] });
    renderPage([CYCLE_MANAGE, CYCLE_ACTIVATE]);
    const section = await rulesSection();
    const table = await within(section).findByRole('table', { name: 'Cycle assignment rules' });

    const mine = rowOf(table, 'Department: Plant (D-PLANT)');
    expect(within(mine).getByText('PLANT')).toBeTruthy();
    expect(within(mine).getByText('20')).toBeTruthy();
    expect(within(mine).getByText('1 Dec 2026')).toBeTruthy();
    // C4: the author's own draft is activated by someone else.
    expect(within(mine).queryByRole('button', { name: 'Activate' })).toBeNull();
    expect(within(mine).getByRole('button', { name: 'Cancel draft' })).toBeTruthy();

    const other = rowOf(table, 'Grade: Staff (G-STAFF)');
    const active = rowOf(table, 'Location: North (L-NORTH)');
    expect(within(active).getByText('(end proposed for 1 Jan 2027)', { exact: false })).toBeTruthy();
    expect(within(active).getByRole('button', { name: 'Confirm end' })).toBeTruthy();

    fireEvent.click(within(other).getByRole('button', { name: 'Activate' }));
    await waitFor(() => expect(callsTo('POST', `/v1/increment-cycle-rules/${R_OTHER}/activate`)).toHaveLength(1));
    expect(callsTo('POST', `/v1/increment-cycle-rules/${R_OTHER}/activate`)[0]!.body).toEqual({ expectedVersion: 1 });
    expect((await within(section).findByRole('status')).textContent).toBe('Rule Grade Staff to SALES activated.');
    // The list is read again after the change.
    await waitFor(() => expect(callsTo('GET', '/v1/increment-cycle-rules')).toHaveLength(2));
  });

  it('FR-091: without the activation duty the rules are listed with no Activate or Confirm end', async () => {
    serve();
    renderPage([CYCLE_MANAGE]);
    const section = await rulesSection();
    const table = await within(section).findByRole('table', { name: 'Cycle assignment rules' });
    expect(within(table).queryByRole('button', { name: 'Activate' })).toBeNull();
    expect(within(table).queryByRole('button', { name: 'Confirm end' })).toBeNull();
    expect(within(table).getAllByRole('button', { name: 'Cancel draft' })).toHaveLength(2);
  });

  it('FR-091: drafts a rule with the exact body, checking the precedence first, and proposes an end with a reason', async () => {
    serve({
      'POST /v1/increment-cycle-rules': [201, rule({ id: '30000000-0000-4000-8000-000000000009' })],
      [`POST /v1/increment-cycle-rules/${R_ACTIVE}/end`]: [200, RULES.items[2]],
    });
    renderPage([CYCLE_MANAGE]);
    const section = await rulesSection();
    await within(section).findByRole('table', { name: 'Cycle assignment rules' });
    const form = within(section).getByRole('form', { name: 'Draft a rule' });
    fireEvent.change(within(form).getByLabelText('Group type'), { target: { value: 'GRADE' } });
    fireEvent.change(within(form).getByLabelText('Grade'), { target: { value: G_STAFF } });
    // One choice per active cycle code, its latest revision.
    const cycleChoices = () => within(within(form).getByLabelText('Cycle')).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    await waitFor(() => expect(cycleChoices()).toEqual(['', C_ANNUAL, C_PLANT, C_SALES]));
    fireEvent.change(within(form).getByLabelText('Cycle'), { target: { value: C_SALES } });
    fireEvent.change(within(form).getByLabelText('Starts on'), { target: { value: '2026-12-01' } });
    fireEvent.change(within(form).getByLabelText('Reason (required)'), { target: { value: 'Staff grade reviews in July (synthetic)' } });
    fireEvent.change(within(form).getByLabelText('Precedence'), { target: { value: '0' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Draft rule' }));
    expect(within(form).getByRole('alert').textContent).toBe('Enter the precedence as a whole number from 1 to 999; lower numbers win.');
    expect(callsTo('POST', '/v1/increment-cycle-rules')).toHaveLength(0);

    fireEvent.change(within(form).getByLabelText('Precedence'), { target: { value: '5' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Draft rule' }));
    await waitFor(() => expect(callsTo('POST', '/v1/increment-cycle-rules')).toHaveLength(1));
    // No end date was given, so none is sent.
    expect(callsTo('POST', '/v1/increment-cycle-rules')[0]!.body).toEqual({
      dimension: 'GRADE',
      groupId: G_STAFF,
      cycleId: C_SALES,
      precedence: 5,
      effectiveFrom: '2026-12-01',
      reason: 'Staff grade reviews in July (synthetic)',
    });
    expect(await within(section).findByText('Rule drafted. It applies once someone else activates it.')).toBeTruthy();

    const active = rowOf(within(section).getByRole('table', { name: 'Cycle assignment rules' }), 'Location: North (L-NORTH)');
    fireEvent.click(within(active).getByRole('button', { name: 'Propose end' }));
    const end = within(active).getByRole('form', { name: 'End the rule for North' });
    fireEvent.change(within(end).getByLabelText('No longer applies from'), { target: { value: '2026-12-15' } });
    fireEvent.change(within(end).getByLabelText('Reason for ending (required)'), { target: { value: 'Location closes (synthetic)' } });
    fireEvent.click(within(end).getByRole('button', { name: 'Propose end' }));
    await waitFor(() => expect(callsTo('POST', `/v1/increment-cycle-rules/${R_ACTIVE}/end`)).toHaveLength(1));
    expect(callsTo('POST', `/v1/increment-cycle-rules/${R_ACTIVE}/end`)[0]!.body).toEqual({ effectiveTo: '2026-12-15', reason: 'Location closes (synthetic)', expectedVersion: 3 });
    expect(await within(section).findByText('End of rule Location North to PLANT proposed; someone else confirms it.')).toBeTruthy();
  });

  it('FR-091: shows the server refusal of an overlapping rule', async () => {
    serve({
      [`POST /v1/increment-cycle-rules/${R_OTHER}/activate`]: [
        409,
        { error: 'PRECEDENCE_TAKEN', message: 'An active rule with the same precedence number covers part of the same period; choose another number', details: { ruleId: R_ACTIVE } },
      ],
    });
    renderPage([CYCLE_MANAGE, CYCLE_ACTIVATE]);
    const section = await rulesSection();
    const table = await within(section).findByRole('table', { name: 'Cycle assignment rules' });
    fireEvent.click(within(rowOf(table, 'Grade: Staff (G-STAFF)')).getByRole('button', { name: 'Activate' }));
    expect((await within(section).findByRole('alert')).textContent).toContain('PRECEDENCE_TAKEN');
    expect(within(section).queryByRole('status')).toBeNull();
  });

  it('FR-091: says which cycle an employee follows on a date and by which rule, listing the matching rules not applied', async () => {
    serve({
      [`GET /v1/employees/${E_ASHA}/increment-cycle`]: [
        200,
        {
          employeeId: E_ASHA,
          on: '2026-12-01',
          source: 'GROUP_RULE',
          cycleCode: 'SALES',
          planId: null,
          ruleId: R_OTHER,
          matchingRules: [
            { id: R_OTHER, dimension: 'GRADE', groupCode: 'G-STAFF', groupName: 'Staff', cycleCode: 'SALES', precedence: 5, applied: true },
            { id: R_MINE, dimension: 'DEPARTMENT', groupCode: 'D-PLANT', groupName: 'Plant', cycleCode: 'PLANT', precedence: 20, applied: false },
          ],
        },
      ],
    });
    renderPage([CYCLE_MANAGE, READ_OPERATIONAL, LIST_EMPLOYEES]);
    const section = await rulesSection();
    fireEvent.change(within(section).getByLabelText('Find employee to explain their cycle'), { target: { value: 'Asha' } });
    fireEvent.click(await within(section).findByRole('button', { name: 'Choose Asha Synthetic (SYN-301)' }));
    fireEvent.change(within(section).getByLabelText('On date (blank for today)'), { target: { value: '2026-12-01' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Explain' }));
    expect(await within(section).findByText('Asha Synthetic (SYN-301) follows SALES on 1 Dec 2026, by the rule for grade Staff (G-STAFF), precedence 5.')).toBeTruthy();
    expect(within(section).getByText('Also matching, not applied: department Plant to PLANT (precedence 20).')).toBeTruthy();
    expect(callsTo('GET', `/v1/employees/${E_ASHA}/increment-cycle`)[0]!.params.get('on')).toBe('2026-12-01');
  });

  it('FR-091: a role that is not company-wide sees no rules section and asks for no rules', async () => {
    serve();
    renderPage([CYCLE_MANAGE, CYCLE_ACTIVATE, READ_OPERATIONAL], 'TEAM');
    await screen.findByRole('heading', { level: 2, name: 'Increment cycles' });
    expect(screen.queryByRole('heading', { level: 2, name: 'Cycle assignment rules' })).toBeNull();
    expect(callsTo('GET', '/v1/increment-cycle-rules')).toHaveLength(0);
  });
});
