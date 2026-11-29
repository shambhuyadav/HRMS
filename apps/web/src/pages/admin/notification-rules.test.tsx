// Reminder timing on the notification rule screens (FR-085 "configurable ... reminder timing"; FR-082; BR-031; decision I-98), jsdom:
// the rule that carries a reminder's timing shows and edits it, the other rules of its event say whose timing they follow, a change
// sends only the field that changed, refusals read in plain words, and the approver sees the timing in force beside the proposed one.
// Harness and fixtures as in ../admin.test.tsx. Synthetic data only.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationRulesPage } from './notification-rules';
import { NotificationRuleApprovalsPage } from './rule-approvals';

const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('../../session', () => ({
  useSession: () => ({
    me: { accountKey: 'syn.admin', companyName: 'Synthetic Co', roleCode: 'SYSTEM_ADMINISTRATOR', roleName: 'System Administrator', scopeKind: 'COMPANY', employeeId: null, displayName: null },
    can: (p: string) => session.permissions.includes(p),
  }),
}));

type Call = { url: string; method: string; body: unknown };
/** A route answers its body with 200, or a `Reply` function answers [status, body] for the request it sees. */
class Reply {
  constructor(readonly answer: (call: Call) => [number, unknown]) {}
}
function mockApi(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const call = { url, method, body: init?.body ? JSON.parse(init.body as string) : undefined };
      calls.push(call);
      const key = Object.keys(routes).find((k) => `${method} ${url}`.startsWith(k));
      const route = key ? routes[key] : undefined;
      const [status, body] = route instanceof Reply ? route.answer(call) : key ? [200, route] : [404, { error: 'NOT_FOUND', message: 'Not found' }];
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}
const renderPage = (ui: JSX.Element) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  session.permissions = [];
});

const MANAGE_RULES = 'notification.manage_rules.operational';
const APPROVE_RULES = 'notification.approve_rules.operational';
const AT = '2026-12-01T09:30';

const rule = (code: string, patch: Record<string, unknown> = {}) => ({
  id: `r-${code}-1`,
  code,
  revision: 1,
  eventType: code,
  channel: 'IN_APP',
  recipientSelector: 'SUBJECT_MANAGER',
  optionalEvent: false,
  active: true,
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
  retryCeiling: 3,
  templateCode: code,
  templateRevision: 1,
  subjectTemplate: 'Confirmation review due',
  bodyTemplate: 'The confirmation review for {{employeeName}} is due on {{dueDate}}.',
  approvedPlaceholders: ['employeeName', 'dueDate'],
  waitBusinessDays: null,
  leadDays: null,
  overdueEveryDays: null,
  status: 'IN_FORCE',
  ...patch,
});
const RULES = [
  rule('CONFIRMATION_DUE', { leadDays: [30, 7, 1, 0] }),
  rule('CONFIRMATION_DUE_HR', { eventType: 'CONFIRMATION_DUE', recipientSelector: 'FALLBACK_REVIEWERS' }),
  rule('APPROVAL_REMINDER', {
    recipientSelector: 'ASSIGNED_REVIEWER',
    subjectTemplate: 'Decision waiting',
    bodyTemplate: 'A {{requestKind}} request has been waiting for your decision for {{waitingDays}} business days.',
    approvedPlaceholders: ['requestKind', 'waitingDays'],
    waitBusinessDays: 2,
  }),
];
const revisionsOf = (calls: Call[], code: string) => calls.filter((c) => c.method === 'POST' && c.url === `/v1/notifications/rules/${code}/revisions`);
const scheduled = (call: Call): [number, unknown] => {
  const body = call.body as { effectiveFrom: string; expectedRevision: number };
  return [201, { id: 'r-new', code: 'X', revision: body.expectedRevision + 1, templateRevision: 1, active: true, effectiveFrom: body.effectiveFrom, status: 'PROPOSED' }];
};

describe('reminder timing on the rules screen (FR-085, BR-031, I-98)', () => {
  it('FR-085, BR-031: shows when a reminder occurs and whose timing another rule of its event follows; a change sends only the new days', async () => {
    session.permissions = [MANAGE_RULES];
    const calls = mockApi({ 'GET /v1/notifications/rules': { items: RULES }, 'POST /v1/notifications/rules/CONFIRMATION_DUE/revisions': new Reply(scheduled) });
    renderPage(<NotificationRulesPage />);
    const due = await screen.findByRole('listitem', { name: 'Rule CONFIRMATION_DUE' });
    const words = '30, 7, 1, 0 days before the due date (0 is the due date)';
    // Once beside the rule, once in its revision's row.
    expect(within(due).getAllByText(words)).toHaveLength(2);
    expect(within(screen.getByRole('listitem', { name: 'Rule CONFIRMATION_DUE_HR' })).getByText('as set on CONFIRMATION_DUE')).toBeTruthy();
    expect(within(screen.getByRole('listitem', { name: 'Rule APPROVAL_REMINDER' })).getAllByText('after 2 business days waiting')).toHaveLength(2);

    // The rule that follows another has no timing of its own to change.
    fireEvent.click(screen.getByRole('button', { name: 'Change CONFIRMATION_DUE_HR' }));
    expect(within(screen.getByRole('form', { name: 'Change CONFIRMATION_DUE_HR' })).queryByLabelText(/Days before the due date/)).toBeNull();
    fireEvent.click(within(screen.getByRole('form', { name: 'Change CONFIRMATION_DUE_HR' })).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(within(due).getByRole('button', { name: 'Change CONFIRMATION_DUE' }));
    const form = screen.getByRole('form', { name: 'Change CONFIRMATION_DUE' });
    const days = within(form).getByLabelText('Days before the due date (comma-separated; 0 is the due date)') as HTMLInputElement;
    expect(days.value).toBe('30, 7, 1, 0');
    fireEvent.change(within(form).getByLabelText('Takes effect from'), { target: { value: AT } });
    fireEvent.change(within(form).getByLabelText('Reason for the change'), { target: { value: 'Reminder timing review (synthetic)' } });
    const submit = within(form).getByRole('button', { name: 'Propose change' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true); // nothing changed yet
    fireEvent.change(days, { target: { value: '14, 3, seven' } });
    expect(submit.disabled).toBe(true);
    expect(within(form).getByText('Enter whole numbers of days.')).toBeTruthy();
    fireEvent.change(days, { target: { value: '14, 3, 0, 30, 3' } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(revisionsOf(calls, 'CONFIRMATION_DUE')).toHaveLength(1));
    expect(revisionsOf(calls, 'CONFIRMATION_DUE')[0]!.body).toEqual({
      expectedRevision: 1,
      effectiveFrom: new Date(AT).toISOString(),
      reason: 'Reminder timing review (synthetic)',
      leadDays: [30, 14, 3, 0],
    });
  });

  it('FR-085: a reminder wait changes with only the number, and the refusal of a value out of bounds reads in plain words', async () => {
    session.permissions = [MANAGE_RULES];
    const answers: [number, unknown][] = [[422, { error: 'TIMING_OUT_OF_RANGE', message: 'out of range', details: { field: 'waitBusinessDays', min: 1, max: 30 } }]];
    const calls = mockApi({
      'GET /v1/notifications/rules': { items: RULES },
      'POST /v1/notifications/rules/APPROVAL_REMINDER/revisions': new Reply((call) => answers.shift() ?? scheduled(call)),
    });
    renderPage(<NotificationRulesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change APPROVAL_REMINDER' }));
    const form = screen.getByRole('form', { name: 'Change APPROVAL_REMINDER' });
    const wait = within(form).getByLabelText('Business days a decision waits before this notice') as HTMLInputElement;
    expect(wait.value).toBe('2');
    fireEvent.change(within(form).getByLabelText('Takes effect from'), { target: { value: AT } });
    fireEvent.change(within(form).getByLabelText('Reason for the change'), { target: { value: 'Reminder timing review (synthetic)' } });
    fireEvent.change(wait, { target: { value: '45' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Propose change' }));
    await waitFor(() => expect(within(form).getByRole('alert').textContent).toBe('The reminder timing must be a whole number of days from 1 to 30.'));
    fireEvent.change(wait, { target: { value: '3' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Propose change' }));
    await waitFor(() => expect(revisionsOf(calls, 'APPROVAL_REMINDER')).toHaveLength(2));
    expect(revisionsOf(calls, 'APPROVAL_REMINDER')[1]!.body).toEqual({
      expectedRevision: 1,
      effectiveFrom: new Date(AT).toISOString(),
      reason: 'Reminder timing review (synthetic)',
      waitBusinessDays: 3,
    });
  });
});

describe('reminder timing on the approvals screen (FR-085, I-98)', () => {
  const proposal = (patch: Record<string, unknown>) => ({
    id: 'r-7',
    code: 'CONFIRMATION_OVERDUE',
    revision: 2,
    version: 1,
    effectiveFrom: '2026-12-01T04:00:00.000Z',
    active: true,
    optionalEvent: false,
    proposalReason: 'Synthetic: remind every 3 days',
    proposedByAccountKey: 'syn.author',
    subjectTemplate: 'Confirmation review overdue',
    bodyTemplate: 'Wording',
    currentActive: true,
    currentSubjectTemplate: 'Confirmation review overdue',
    currentBodyTemplate: 'Wording',
    waitBusinessDays: null,
    leadDays: null,
    overdueEveryDays: 3,
    currentWaitBusinessDays: null,
    currentLeadDays: null,
    currentOverdueEveryDays: 7,
    ...patch,
  });

  it('FR-085, BR-031: the approver sees the timing in force beside the proposed timing, and nothing about timing when it does not change', async () => {
    session.permissions = [APPROVE_RULES];
    mockApi({ 'GET /v1/notifications/rules/proposals': { items: [proposal({}), proposal({ id: 'r-8', code: 'CONFIRMATION_OVERDUE_X', overdueEveryDays: 7 })] } });
    renderPage(<NotificationRuleApprovalsPage />);
    const changed = await screen.findByRole('listitem', { name: 'Proposed change to CONFIRMATION_OVERDUE' });
    expect(within(changed).getByText('Timing now').nextElementSibling!.textContent).toBe('every 7 days while overdue');
    expect(within(changed).getByText('Proposed timing').nextElementSibling!.textContent).toBe('every 3 days while overdue');
    expect(within(screen.getByRole('listitem', { name: 'Proposed change to CONFIRMATION_OVERDUE_X' })).queryByText('Proposed timing')).toBeNull();
  });
});
