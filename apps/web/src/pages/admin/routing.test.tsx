// Dated fallback reviewers on the routing screen (FR-003 "maintain manager and reviewer assignments with start/end dates"; BR-005;
// decision I-98), jsdom: each listed reviewer shows a period that is not simply open-ended, and the editor sets a start or an end
// with the list, sending only the dates that changed. Harness and fixtures as in ../admin.test.tsx. Synthetic data only.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoutingPage } from './routing';

vi.mock('../../session', () => ({
  useSession: () => ({
    me: { accountKey: 'syn.admin', companyName: 'Synthetic Co', roleCode: 'HR_ADMINISTRATOR', roleName: 'HR Administrator', scopeKind: 'COMPANY', employeeId: null, displayName: null },
    can: () => false,
  }),
}));

type Call = { url: string; method: string; body: unknown };
function mockApi(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body ? JSON.parse(init.body as string) : undefined });
      const key = Object.keys(routes).find((k) => `${method} ${url}`.startsWith(k));
      const [status, body] = key ? [200, routes[key]] : [404, { error: 'NOT_FOUND', message: 'Not found' }];
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}
const renderPage = (ui: JSX.Element) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const candidate = (id: string, name: string) => ({ userId: `u-${id}`, accountKey: `syn.${id}`, employeeCode: null, displayName: name });
const listed = (id: string, priority: number, period: Record<string, unknown>) => ({ userId: `u-${id}`, accountKey: `syn.${id}`, priority, eligible: true, ...period });

describe('dated fallback reviewers (FR-003, BR-005, I-98)', () => {
  it('FR-003, BR-005: shows each reviewer’s period and saves new dates with the list, only those that changed', async () => {
    const calls = mockApi({
      'GET /v1/workflows/profile_change/candidates': {
        kind: 'profile_change',
        items: [candidate('a', 'Reviewer A'), candidate('b', 'Reviewer B'), candidate('c', 'Reviewer C'), candidate('d', 'Reviewer D'), candidate('e', 'Reviewer E')],
      },
      'GET /v1/workflows': {
        items: [
          {
            kind: 'profile_change',
            routingKind: null,
            steps: [{ sequence: 1, permission: 'employee.update.operational', selectionRule: 'HR_FALLBACK_LIST', conditionCode: null }],
            fallbackReviewers: [
              listed('a', 1, { effectiveFrom: '2026-01-05', effectiveTo: null, periodStatus: 'IN_FORCE' }),
              listed('b', 2, { effectiveFrom: '2026-12-01', effectiveTo: null, periodStatus: 'STARTS_LATER' }),
              listed('c', 3, { effectiveFrom: '2026-01-05', effectiveTo: '2026-11-01', periodStatus: 'ENDED' }),
              listed('d', 4, { effectiveFrom: '2026-01-05', effectiveTo: '2027-01-01', periodStatus: 'IN_FORCE' }),
            ],
          },
        ],
      },
      'PUT /v1/workflows/profile_change/fallback-reviewers': { kind: 'profile_change', reviewers: [] },
    });
    renderPage(<RoutingPage />);
    const badge = async (name: string) => (await screen.findByText(name)).parentElement!.textContent;
    expect(await badge('Reviewer A')).toBe('1. Reviewer A');
    expect(await badge('Reviewer B')).toBe('2. Reviewer B (on the list from 1 Dec 2026)');
    expect(await badge('Reviewer C')).toBe('3. Reviewer C (off the list since 1 Nov 2026)');
    expect(await badge('Reviewer D')).toBe('4. Reviewer D (off the list from 1 Jan 2027)');

    fireEvent.click(screen.getByText('Edit list'));
    // The editor starts from the stored dates.
    expect(((await screen.findByLabelText('On the list from (Reviewer B)')) as HTMLInputElement).value).toBe('2026-12-01');
    expect((screen.getByLabelText('Off the list from (Reviewer D)') as HTMLInputElement).value).toBe('2027-01-01');
    fireEvent.change(screen.getByLabelText('Off the list from (Reviewer A)'), { target: { value: '2027-03-01' } });
    fireEvent.change(screen.getByLabelText('Off the list from (Reviewer D)'), { target: { value: '' } });
    fireEvent.click(screen.getByLabelText(/Reviewer E/));
    fireEvent.change(screen.getByLabelText('On the list from (Reviewer E)'), { target: { value: '2026-12-15' } });
    fireEvent.click(screen.getByText('Save list'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({
      reviewers: [
        { userId: 'u-a', priority: 1, effectiveTo: '2027-03-01' },
        { userId: 'u-b', priority: 2 },
        { userId: 'u-c', priority: 3 },
        { userId: 'u-d', priority: 4, effectiveTo: null },
        { userId: 'u-e', priority: 5, effectiveFrom: '2026-12-15' },
      ],
    });
  });
});
