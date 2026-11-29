// The tax inputs screen's approvals and tax adjustments (jsdom; FR-031, FR-036; I-93): each recorded value shows its approval state and
// what the tax uses meanwhile; an approver decides batches someone else uploaded, a rejection only with a reason. Synthetic data only.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaxInputsPage } from './tax-inputs';

const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('../../session', () => ({
  useSession: () => ({ stored: { companyId: 'c-1', assignmentId: 'a-1' }, me: { employeeId: null, scopeKind: 'COMPANY' }, can: (p: string) => session.permissions.includes(p) }),
}));

const READ = 'payroll_tax_input.read.amount';
const APPROVE = 'payroll_tax_input.approve.amount';
const ADJUST = 'payroll_tax_input.adjust.amount';
const NO_ADJUSTMENTS: Reply = [200, { items: [] }];

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
type Reply = [number, unknown];
/** Answers by "METHOD path-prefix" (the longest match); an import's own batch list answers an empty page. */
function serve(routes: Record<string, Reply>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      const key = Object.keys(routes)
        .filter((k) => `${method} ${url}`.startsWith(k))
        .sort((a, b) => b.length - a.length)[0];
      const [status, body] = key ? routes[key]! : /-imports\?page=/.test(url) ? [200, { items: [], total: 0, page: 1, pageSize: 10 }] : [404, { error: 'NOT_FOUND', message: 'Not found' }];
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <TaxInputsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

const VIEW: Reply = [
  200,
  {
    tdsProjection: { status: 'FED_WHEN_APPROVED', reason: 'Only approved values feed the TDS projection.' },
    items: [
      {
        employeeId: 'e1',
        employeeCode: 'E1',
        employeeName: 'Asha Rao',
        perquisites: [
          { month: '2026-05', perquisiteType: 'MOTOR_CAR', value: '1200.00', revision: 2, approval: 'AWAITING_APPROVAL', inTax: { revision: 1, value: '1000.00' } },
          { month: '2026-06', perquisiteType: 'MOTOR_CAR', value: '800.00', revision: 1, approval: 'REJECTED', inTax: null },
        ],
        pastSalary: [{ source: 'BEFORE_GO_LIVE', fromMonth: '2026-04', toMonth: '2026-09', taxableSalary: '1200000.00', tdsDeducted: '146250.00', revision: 1, approval: 'APPROVED', inTax: { revision: 1, taxableSalary: '1200000.00', tdsDeducted: '146250.00' } }],
      },
    ],
  },
];
const batch = (id: string, yours: boolean) => ({ id, template: 'PERQUISITES_V1', fileName: `${id}.csv`, rowCount: 1, committedAt: '2026-11-20T10:00:00Z', state: 'AWAITING_APPROVAL', yours });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  session.permissions = [];
});

describe('tax inputs: approval and adjustments (FR-031, FR-036; I-93)', () => {
  it('FR-031: each recorded value shows its approval, and what the tax uses until a correction is approved', async () => {
    session.permissions = [READ];
    const calls = serve({ 'GET /v1/payroll-extras/tax-inputs': VIEW, 'GET /v1/payroll-extras/tax-adjustments': NO_ADJUSTMENTS });
    show();
    const table = await screen.findByRole('table', { name: 'Recorded inputs' });
    expect(within(table).getByText(/May 2026 motor car 1,200.00 \(awaiting approval; tax uses 1,000.00\)/)).toBeTruthy();
    expect(within(table).getByText(/Jun 2026 motor car 800.00 \(rejected; not in tax\)/)).toBeTruthy();
    expect(within(table).getByText(/salary 12,00,000.00, TDS 1,46,250.00 \(approved\)/)).toBeTruthy();
    // Without the approval key there is no queue, and it is never asked for.
    expect(screen.queryByText('Batches awaiting approval')).toBeNull();
    expect(calls.some((c) => c.url.includes('tax-input-batches'))).toBe(false);
  });

  it('FR-031: an approver opens a batch, approves it, rejects another only with a reason, and is offered no decision on their own', async () => {
    session.permissions = [READ, APPROVE];
    const calls = serve({
      'GET /v1/payroll-extras/tax-inputs': VIEW,
      'GET /v1/payroll-extras/tax-adjustments': NO_ADJUSTMENTS,
      'GET /v1/payroll-extras/tax-input-batches?state=AWAITING_APPROVAL': [200, { items: [batch('b1', false), batch('b2', false), batch('b3', true)] }],
      'GET /v1/payroll-extras/tax-input-batches/b1': [
        200,
        { ...batch('b1', false), scopeComplete: true, perquisites: [{ employeeCode: 'E1', employeeName: 'Asha Rao', month: '2026-05', perquisiteType: 'MOTOR_CAR', value: '1200.00' }], pastSalary: [] },
      ],
      'POST /v1/payroll-extras/tax-input-batches/b1/decision': [200, { ...batch('b1', false), state: 'APPROVED' }],
      'POST /v1/payroll-extras/tax-input-batches/b2/decision': [200, { ...batch('b2', false), state: 'REJECTED' }],
    });
    show();
    const queue = await screen.findByRole('table', { name: 'Batches awaiting approval' });
    const rows = within(queue).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    // One's own batch: no decision buttons, and why.
    expect(within(rows[2]!).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(rows[2]!).getByText(/Uploaded by you/)).toBeTruthy();

    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Show rows' }));
    expect(within(await screen.findByRole('table', { name: 'Perquisites in the batch' })).getByText('Asha Rao (E1)')).toBeTruthy();
    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/b1/decision'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/b1/decision'))!.body).toEqual({ decision: 'APPROVE' });
    // The buttons wait while a decision is being sent.
    const rejectOf = () => within(within(screen.getByRole('table', { name: 'Batches awaiting approval' })).getAllByRole('row')[2]!).getByRole('button', { name: 'Reject' }) as HTMLButtonElement;
    await waitFor(() => expect(rejectOf().disabled).toBe(false));

    // A rejection is sent only with the reason given; a blank answer sends nothing.
    const prompt = vi.spyOn(window, 'prompt').mockReturnValueOnce('   ').mockReturnValueOnce('The register shows 1,000');
    fireEvent.click(rejectOf());
    expect(calls.some((c) => c.url.endsWith('/b2/decision'))).toBe(false);
    fireEvent.click(rejectOf());
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/b2/decision'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/b2/decision'))!.body).toEqual({ decision: 'REJECT', reason: 'The register shows 1,000' });
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it('FR-036: a tax adjustment is proposed with its reason, decided only by someone else, and rejected only with a reason', async () => {
    session.permissions = [READ, ADJUST, APPROVE];
    const adjustment = (id: string, over: Record<string, unknown>) => ({
      id,
      employeeCode: 'E1',
      employeeName: 'Asha Rao',
      amount: '12000.00',
      reason: 'Tax on interest income',
      state: 'PROPOSED',
      decisionReason: null,
      version: 1,
      yours: false,
      ...over,
    });
    const calls = serve({
      'GET /v1/payroll-extras/tax-inputs': VIEW,
      'GET /v1/payroll-extras/tax-input-batches': [200, { items: [] }],
      'GET /v1/payroll-extras/tax-adjustments': [
        200,
        { items: [adjustment('a1', { yours: true }), adjustment('a2', {}), adjustment('a3', { amount: '-5000.50', state: 'REJECTED', decisionReason: 'No evidence of the relief' })] },
      ],
      'POST /v1/payroll-extras/tax-adjustments': [201, adjustment('a4', { yours: true })],
      'POST /v1/payroll-extras/tax-adjustments/a2/decision': [200, adjustment('a2', { state: 'APPROVED', version: 2 })],
    });
    show();
    const table = await screen.findByRole('table', { name: 'Tax adjustments' });
    const rows = within(table).getAllByRole('row').slice(1);
    // One's own proposal: no decision, and why; a decided one: its state and the decision's reason.
    expect(within(rows[0]!).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(rows[0]!).getByText(/Proposed by you/)).toBeTruthy();
    expect(within(rows[2]!).getByText(/-5,000.50/)).toBeTruthy();
    expect(within(rows[2]!).getByText(/No evidence of the relief/)).toBeTruthy();
    expect(within(rows[2]!).queryByRole('button', { name: 'Approve' })).toBeNull();

    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/a2/decision'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/a2/decision'))!.body).toEqual({ decision: 'APPROVE', expectedVersion: 1 });

    const form = screen.getByRole('form', { name: 'Propose a tax adjustment' });
    fireEvent.change(within(form).getByLabelText('Employee code'), { target: { value: 'E1' } });
    fireEvent.change(within(form).getByLabelText(/Amount for/), { target: { value: '12000' } });
    fireEvent.change(within(form).getByLabelText('Reason'), { target: { value: 'Tax on interest income' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Propose adjustment' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url === '/v1/payroll-extras/tax-adjustments')).toBe(true));
    expect(calls.find((c) => c.method === 'POST' && c.url === '/v1/payroll-extras/tax-adjustments')!.body).toEqual({
      employeeCode: 'E1',
      amount: '12000',
      reason: 'Tax on interest income',
      fiscalYear: expect.stringMatching(/^\d{4}-\d{2}$/),
    });

    // Without the adjust key there is no form; without the approval key, no decision.
    cleanup();
    session.permissions = [READ];
    show();
    await screen.findByRole('table', { name: 'Tax adjustments' });
    expect(screen.queryByRole('form', { name: 'Propose a tax adjustment' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
});
