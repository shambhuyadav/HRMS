// Arrears refusals in plain words (FR-035; I-95), jsdom: raising a case that would compare a salary revision without monthly salary
// components, and approving a case whose valuation changed after it was raised, are explained in words a person can act on, with the
// code kept for support; any other refusal keeps the server's own words. Synthetic data only.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAYROLL_ADJUSTMENT_SCREENS, PAYROLL_ADJUSTMENT_TASK_QUEUES } from './payroll-adjustments';

const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('../session', () => ({
  useSession: () => ({
    stored: { token: 'synthetic-token', companies: [], companyId: 'c1', assignmentId: 'a1' },
    me: { userId: 'maker-user', scopeKind: 'COMPANY', employeeId: null, roleCode: 'HR_ADMINISTRATOR' },
    can: (permission: string) => session.permissions.includes(permission),
  }),
}));

const READ = 'payroll_arrears.read.amount';
const PROPOSE = 'payroll_arrears.propose.amount';
const DECIDE = 'payroll_arrears.decide.amount';

type Reply = [number, unknown];
let calls: { method: string; path: string }[] = [];
function serve(routes: Record<string, Reply>) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://hrms.test');
      const method = init?.method ?? 'GET';
      calls.push({ method, path: url.pathname });
      const reply = routes[`${method} ${url.pathname}`] ?? ([404, { error: 'NOT_FOUND', message: `No mock for ${method} ${url.pathname}` }] as Reply);
      return new Response(JSON.stringify(reply[1]), { status: reply[0], headers: { 'content-type': 'application/json' } });
    }),
  );
}
const tree = (Component: React.ComponentType) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <MemoryRouter>
      <Component />
    </MemoryRouter>
  </QueryClientProvider>
);

const CANDIDATE = { employeeCode: 'SYN-002', employeeName: 'Ravi Synthetic', sourceRevisionId: 'sa2', sourceEffectiveFrom: '2026-03-16', originRecordId: 'r2', periodCode: '2026-03', currencyCode: 'INR' };
const SUBMITTED_CASE = {
  id: 'c1',
  employeeCode: 'SYN-001',
  employeeName: 'Asha Synthetic',
  sourceRevisionId: 'sa1',
  sourceEffectiveFrom: '2026-03-16',
  periodCode: '2026-03',
  currencyCode: 'INR',
  reason: 'Synthetic',
  state: 'SUBMITTED',
  lines: [{ componentCode: 'BASIC', amount: '3096.7700' }],
  totalEntered: '3096.7700',
};

const decideQueue = () => {
  const queue = PAYROLL_ADJUSTMENT_TASK_QUEUES.find((q) => q.title === 'Arrears cases')!;
  session.permissions = [DECIDE];
  render(tree(queue.component));
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  session.permissions = [];
});

describe('arrears refusals in plain words (FR-035, I-95)', () => {
  it('FR-035: raising a case against a revision without monthly salary components is refused in plain words, never valued as zero pay', async () => {
    serve({
      'GET /v1/payroll/arrears-cases': [200, { items: [], total: 0, calculation: { status: 'CALCULATED', message: 'Amounts are calculated.' } }],
      'GET /v1/payroll/arrears-cases/candidates': [200, { items: [CANDIDATE], total: 1 }],
      'POST /v1/payroll/arrears-cases': [409, { error: 'SALARY_COMPONENTS_MISSING', message: 'Server text', details: { arrangementIds: ['sa2'] } }],
    });
    session.permissions = [READ, PROPOSE];
    render(tree(PAYROLL_ADJUSTMENT_SCREENS.find((s) => s.path === '/payroll/arrears')!.component));
    fireEvent.click(await screen.findByRole('button', { name: 'Raise a case' }));
    const form = screen.getByRole('form', { name: 'Raise arrears for SYN-002 2026-03' });
    fireEvent.change(within(form).getByLabelText('Reason'), { target: { value: 'Increment approved after March was processed' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Raise the case' }));
    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toBe(
      'A salary revision this case compares has no monthly salary components, so its pay cannot be worked out. Set its components in payroll, then raise or approve the case again. (SALARY_COMPONENTS_MISSING)',
    );
    expect(alert.textContent).not.toContain('Server text');
  });

  it('FR-035: an approval refused because what was given for those days changed says to return and raise the case again', async () => {
    serve({
      'GET /v1/payroll/arrears-cases/tasks/mine': [200, { items: [{ taskId: 'task1', case: SUBMITTED_CASE }] }],
      'POST /v1/payroll/arrears-tasks/task1/decision': [409, { error: 'REVALUATION_REQUIRED', message: 'Server text', details: { calculated: [{ componentCode: 'BASIC', amount: '1741.9400' }] } }],
    });
    decideQueue();
    const form = await screen.findByRole('form', { name: 'Decide the arrears of SYN-001' });
    fireEvent.click(within(form).getByRole('button', { name: 'Approve' }));
    const alert = await within(form).findByRole('alert');
    expect(alert.textContent).toContain('Return the case, then raise it again so it is calculated now. (REVALUATION_REQUIRED)');
    expect(alert.textContent).not.toContain('Server text');
  });

  it('FR-035: a refusal the screen has no words for keeps the server message and code', async () => {
    serve({
      'GET /v1/payroll/arrears-cases/tasks/mine': [200, { items: [{ taskId: 'task1', case: SUBMITTED_CASE }] }],
      'POST /v1/payroll/arrears-tasks/task1/decision': [409, { error: 'SOURCE_SUPERSEDED', message: 'This salary revision was corrected after the case was raised; return or reject the case' }],
    });
    decideQueue();
    const form = await screen.findByRole('form', { name: 'Decide the arrears of SYN-001' });
    fireEvent.click(within(form).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
    expect((await within(form).findByRole('alert')).textContent).toContain('This salary revision was corrected after the case was raised; return or reject the case (SOURCE_SUPERSEDED)');
  });
});
