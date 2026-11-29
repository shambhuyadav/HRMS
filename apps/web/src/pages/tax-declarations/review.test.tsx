// Form 16 Part B working data with the approved tax inputs (jsdom; FR-107, FR-108, FR-036; I-93): salary before go-live and
// perquisites included in the gross, an approved upload in place of Form 12B, and the tax due with an approved adjustment, each shown
// only when the server returns it. Synthetic data only.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TAX_SCREENS } from '../tax-declarations';

const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('../../session', () => ({
  useSession: () => ({
    stored: { token: 'synthetic-token', companies: [], companyId: 'c1', assignmentId: 'a1' },
    me: { userId: 'b0000000-0000-4000-8000-000000000001', scopeKind: 'COMPANY', employeeId: null, roleCode: 'HR_ADMINISTRATOR' },
    can: (permission: string) => session.permissions.includes(permission),
  }),
}));

type Reply = [number, unknown];
/** Answers by "METHOD pathname"; anything else is a 404. */
function serve(routes: Record<string, Reply>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://hrms.test');
      const [status, body] = routes[`${init?.method ?? 'GET'} ${url.pathname}`] ?? [404, { error: 'NOT_FOUND', message: 'No mock' }];
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
}
const showReview = () => {
  session.permissions = ['tax_declaration.read.tax'];
  const Review = TAX_SCREENS.find((s) => s.path === '/payroll/tax-review')!.component;
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Review />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};
const LISTS: Record<string, Reply> = { 'GET /v1/tax-declarations': [200, { items: [], total: 0 }], 'GET /v1/tax-proofs': [200, { items: [], total: 0 }] };
const PART_B = {
  status: 'CALCULATED',
  regime: 'NEW',
  regimeSource: 'DEFAULT',
  salary: { processedMonths: 1, grossSalary: '1660000.00', exemptAllowances: '0.00', tdsDeducted: '130460.00', finalSettlement: null },
  standardDeduction: '75000.00',
  hraExemption: null,
  previousEmployment: null,
  deductions: [],
  taxableIncome: '1585000.00',
  tax: { slabTax: '117750.00', rebate: '0.00', surcharge: '0.00', cess: '4710.00', total: '122460.00' },
  balance: '0.00',
  partA: { status: 'NOT_AVAILABLE', reason: 'Part A comes from TRACES.' },
};

const figures = async () => {
  const form = await screen.findByRole('form', { name: 'Form 16 Part B' });
  fireEvent.change(within(form).getByLabelText('Employee ID'), { target: { value: 'e0000000-0000-4000-8000-000000000009' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Show Part B' }));
  return (await screen.findByLabelText('Part B figures')).textContent ?? '';
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  session.permissions = [];
});

describe('Form 16 Part B with the approved tax inputs (FR-107, FR-108, FR-036; I-93)', () => {
  it('FR-107 FR-108: shows salary before go-live, perquisites, an upload in place of Form 12B and the tax due with an approved adjustment', async () => {
    serve({
      ...LISTS,
      'GET /v1/payroll/form16/part-b': [
        200,
        {
          ...PART_B,
          salary: { ...PART_B.salary, beforeGoLive: { taxableSalary: '1400000.00', tdsDeducted: '100000.00' }, perquisites: '60000.00' },
          previousEmployment: { salary: '800000.00', tds: '40000.00', source: 'PAST_SALARY_UPLOAD' },
          taxAdjustment: '8000.00',
          taxDue: '130460.00',
        },
      ],
    });
    showReview();
    const text = await figures();
    expect(text).toContain('Salary here before go-live (included)');
    expect(text).toContain('Perquisites (included)');
    expect(text).toContain('from the approved past salary upload');
    expect(text).toContain('Tax adjustments approved');
    expect(text).toContain('Tax due');
  });

  it('FR-107: with nothing approved, Part B shows none of them', async () => {
    serve({ ...LISTS, 'GET /v1/payroll/form16/part-b': [200, PART_B] });
    showReview();
    const text = await figures();
    expect(text).toContain('Tax for the year');
    for (const label of ['before go-live', 'Perquisites', 'Tax adjustments approved', 'Tax due', 'past salary upload']) expect(text).not.toContain(label);
  });
});
