// Attendance control (jsdom; FR-021; E07): filters reach the server as chosen, a day shows its source punches beside the
// derived result and why the status changed, an amendment is offered only with the duty and never on a locked day, and
// the export takes the same filters. Synthetic data only.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ATTENDANCE_CONTROL_SCREENS } from './attendance-control';

const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('../session', () => ({
  useSession: () => ({ stored: { companyId: 'c-1', assignmentId: 'a-1' }, me: { employeeId: null, scopeKind: 'COMPANY' }, can: (p: string) => session.permissions.includes(p) }),
}));

type Reply = [number, unknown];
type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
function mockApi(routes: Record<string, Reply>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const call: Call = { method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(init.body as string) : undefined };
      calls.push(call);
      const key = Object.keys(routes)
        .filter((k) => `${call.method} ${url}`.startsWith(k))
        .sort((a, b) => b.length - a.length)[0];
      const [status, body]: Reply = key === undefined ? [404, { error: 'NOT_FOUND', message: 'Not found' }] : routes[key]!;
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}
const Page = ATTENDANCE_CONTROL_SCREENS[0]!.component;
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Page />
      </MemoryRouter>
    </QueryClientProvider>,
  );
const row = (over: Record<string, unknown> = {}) => ({
  id: 'r-1',
  employeeId: 'e-1',
  employeeCode: 'SYN1',
  employeeName: 'Synthetic One',
  departmentCode: 'ENG',
  locationCode: 'HQ',
  workDate: '2026-03-02',
  status: 'PRESENT',
  workedMinutes: 480,
  scheduledNetMinutes: 480,
  late: true,
  earlyDeparture: false,
  exceptionCode: null,
  amended: false,
  version: 3,
  shiftCode: 'DAY',
  policyCode: 'DEFAULT',
  policyRevision: 2,
  payrollLocked: false,
  ...over,
});
const DAY = {
  derived: { status: 'PRESENT', workedMinutes: 480, scheduledNetMinutes: 480, exceptionCode: null, shiftCode: 'DAY', policyCode: 'DEFAULT', policyRevision: 2 },
  punches: [{ occurredAt: '2026-03-02T03:30:00.000Z', direction: 'IN', sourceKind: 'BIOMETRIC_API' }],
};
const LOG = {
  items: [{ occurredAt: '2026-03-03T03:30:00.000Z', oldStatus: 'ABSENT', newStatus: 'PRESENT', actorUserId: 'u-1' }],
  revisions: [{ occurredAt: '2026-03-02T20:00:00.000Z', cause: 'PROCESSING', status: 'EXCEPTION', workedMinutes: 0, exceptionCode: 'MISSING_OUT_PUNCH', policyCode: 'DEFAULT', policyRevision: 1 }],
};
/** BR-037: the queue of late punches the amendment duty is shown, here empty. */
const NO_LATE_PUNCHES = { items: [], total: 0, page: 1, pageSize: 25 };
const choosePeriod = () => {
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-03-01' } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-03-31' } });
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  session.permissions = [];
});

describe('attendance control (FR-021, E07)', () => {
  it('asks for nothing before a period, sends the chosen filters, and sends a minute comparison only when whole', async () => {
    const calls = mockApi({ 'GET /v1/attendance/records': [200, { items: [row()], total: 26, page: 1, pageSize: 25 }] });
    open();
    expect(calls.filter((c) => c.url.startsWith('/v1/attendance/records'))).toHaveLength(0);
    choosePeriod();
    expect(await screen.findByText('Synthetic One (SYN1)')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('26 days');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'PRESENT' } });
    fireEvent.change(screen.getByLabelText('Entity (minutes of)'), { target: { value: 'SHORTFALL' } });
    await waitFor(() => expect(calls.some((c) => c.url.includes('status=PRESENT'))).toBe(true));
    expect(calls.some((c) => c.url.includes('minuteField'))).toBe(false);
    fireEvent.change(screen.getByLabelText('Compared'), { target: { value: 'GTE' } });
    fireEvent.change(screen.getByLabelText('Number of minutes'), { target: { value: '30' } });
    await waitFor(() => expect(calls.some((c) => c.url.includes('minuteField=SHORTFALL') && c.url.includes('minuteOp=GTE') && c.url.includes('minuteValue=30'))).toBe(true));
    fireEvent.click(screen.getByText('Next page'));
    await waitFor(() => expect(calls.some((c) => c.url.includes('page=2'))).toBe(true));
  });

  it('E07 the entity of the minute comparison includes late and overtime-candidate minutes, shown on the row (I-78 item 6)', async () => {
    const calls = mockApi({ 'GET /v1/attendance/records': [200, { items: [row({ lateMinutes: 11, overtimeCandidateMinutes: 45 })], total: 1, page: 1, pageSize: 25 }] });
    open();
    choosePeriod();
    expect(await screen.findByText('late 11 min')).toBeTruthy();
    expect(screen.getByText('overtime candidate 45 min')).toBeTruthy();
    expect(screen.getByText(/Organisation and working organisation: the company you are acting for/)).toBeTruthy();
    const entity = screen.getByLabelText('Entity (minutes of)') as HTMLSelectElement;
    // 0265 (CL-050) added early-departure minutes beside late and overtime-candidate minutes.
    expect([...entity.options].map((o) => o.value)).toEqual(['', 'WORKED', 'SCHEDULED', 'SHORTFALL', 'LATE', 'EARLY_DEPARTURE', 'OVERTIME_CANDIDATE']);
    fireEvent.change(entity, { target: { value: 'OVERTIME_CANDIDATE' } });
    fireEvent.change(screen.getByLabelText('Compared'), { target: { value: 'GTE' } });
    fireEvent.change(screen.getByLabelText('Number of minutes'), { target: { value: '30' } });
    await waitFor(() => expect(calls.some((c) => c.url.includes('minuteField=OVERTIME_CANDIDATE') && c.url.includes('minuteValue=30'))).toBe(true));
  });

  it('opens a day with its source punches, policy revision and why the status changed', async () => {
    mockApi({
      'GET /v1/attendance/records?': [200, { items: [row()], total: 1, page: 1, pageSize: 25 }],
      'GET /v1/attendance/records/r-1/day': [200, DAY],
      'GET /v1/attendance/records/r-1/amendments': [200, LOG],
    });
    open();
    choosePeriod();
    fireEvent.click(await screen.findByRole('button', { name: 'Open SYN1' }));
    expect(await screen.findByText('Biometric device')).toBeTruthy();
    expect(screen.getByText(/Result: Present, 480 of 480 minutes, policy DEFAULT revision 2/)).toBeTruthy();
    expect(await screen.findByText(/amended from Absent to Present/)).toBeTruthy();
    expect(screen.getByText(/reprocessing replaced Exception, 0 minutes, policy DEFAULT revision 1, exception MISSING_OUT_PUNCH/)).toBeTruthy();
    expect(screen.queryByText('Amend')).toBeNull(); // no amendment without the duty
  });

  it('amends with a reason under the version shown, and shows a refusal as the server words it', async () => {
    session.permissions = ['attendance.amend.operational'];
    const calls = mockApi({
      'GET /v1/attendance/late-punches': [200, NO_LATE_PUNCHES],
      'GET /v1/attendance/records?': [200, { items: [row()], total: 1, page: 1, pageSize: 25 }],
      'GET /v1/attendance/records/r-1/day': [200, DAY],
      'GET /v1/attendance/records/r-1/amendments': [200, { items: [], revisions: [] }],
      'POST /v1/attendance/records/r-1/amend': [422, { error: 'NO_APPROVED_LEAVE', message: 'No approved full-day leave covers this date' }],
    });
    open();
    choosePeriod();
    fireEvent.click(await screen.findByRole('button', { name: 'Open SYN1' }));
    expect(await screen.findByText('The result has not changed since it was first evaluated.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Amend to'), { target: { value: 'LEAVE' } });
    fireEvent.change(screen.getByLabelText('Reason for the amendment'), { target: { value: 'Synthetic reason' } });
    fireEvent.click(screen.getByRole('button', { name: 'Amend' }));
    expect((await screen.findByRole('alert')).textContent).toContain('No approved full-day leave covers this date');
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ expectedVersion: 3, status: 'LEAVE', reason: 'Synthetic reason' }]);
  });

  it('a day a processed payroll used says so and offers no amendment, whatever the duty', async () => {
    session.permissions = ['attendance.amend.operational'];
    mockApi({
      'GET /v1/attendance/late-punches': [200, NO_LATE_PUNCHES],
      'GET /v1/attendance/records?': [200, { items: [row({ payrollLocked: true })], total: 1, page: 1, pageSize: 25 }],
      'GET /v1/attendance/records/r-1/day': [200, DAY],
      'GET /v1/attendance/records/r-1/amendments': [200, { items: [], revisions: [] }],
    });
    open();
    choosePeriod();
    fireEvent.click(await screen.findByRole('button', { name: 'Open SYN1' }));
    expect(await screen.findByText(/A processed payroll used this day/)).toBeTruthy();
    expect(screen.queryByLabelText('Amend to')).toBeNull();
  });

  it('exports with the filters shown, only with the export duty', async () => {
    session.permissions = ['attendance.export.operational'];
    const calls = mockApi({ 'GET /v1/attendance/records?': [200, { items: [row()], total: 1, page: 1, pageSize: 25 }], 'POST /v1/reports': [201, { id: 'r-9' }], 'GET /v1/reports/r-9': [200, { state: 'QUEUED', rowCount: null, failureCode: null }] });
    open();
    choosePeriod();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'ABSENT' } });
    fireEvent.click(await screen.findByText('Export this list'));
    await waitFor(() => expect(calls.filter((c) => c.url === '/v1/reports').map((c) => c.body)).toEqual([{ reportCode: 'ATTENDANCE_REGISTER', filters: { from: '2026-03-01', to: '2026-03-31', status: 'ABSENT' } }]));
    cleanup();
    session.permissions = [];
    open();
    choosePeriod();
    await screen.findByText('Synthetic One (SYN1)');
    expect(screen.queryByText('Export this list')).toBeNull();
  });
});

// FR-022 "Run Eod" on this screen (docs/03 I-96 item 1): the existing processing route, behind its own duty, with the run's outcome.
describe('process attendance for a date (FR-022)', () => {
  const PROCESS = 'attendance.process.operational';
  const job = (state: string, result: Record<string, unknown>) => ({
    id: 'job-1',
    kind: 'ATTENDANCE_PROCESSING',
    state,
    parameters: { workDate: '2026-03-02' },
    processed: 2,
    result,
    errorCode: null,
    attempts: 1,
    nextAttemptAt: null,
    createdAt: '2026-03-03T03:30:00.000Z',
    startedAt: '2026-03-03T03:30:00.000Z',
    finishedAt: state === 'COMPLETED' ? '2026-03-03T03:31:00.000Z' : null,
  });
  const COUNTS = { workDate: '2026-03-02', employees: 2, CREATED: 0, UPDATED: 0, UNCHANGED: 1, SKIPPED_AMENDED: 0, SKIPPED_LOCKED: 1, NO_POLICY: 0 };

  it('FR-022: the action is offered only with the processing duty', () => {
    session.permissions = ['attendance.amend.operational'];
    mockApi({ 'GET /v1/attendance/late-punches': [200, NO_LATE_PUNCHES] });
    open();
    expect(screen.queryByRole('form', { name: 'Process attendance for a date' })).toBeNull();
    cleanup();
    session.permissions = [PROCESS];
    open();
    expect(screen.getByRole('form', { name: 'Process attendance for a date' })).toBeTruthy();
  });

  it('FR-022: processes the chosen date through the processing route and shows the run and its counts; a second press runs it again', async () => {
    session.permissions = [PROCESS];
    const calls = mockApi({
      'POST /v1/attendance/processing': [202, { jobId: 'job-1', state: 'QUEUED' }],
      'GET /v1/bulk-jobs/job-1': [200, job('COMPLETED', COUNTS)],
    });
    open();
    const process = screen.getByRole('button', { name: 'Process attendance' }) as HTMLButtonElement;
    expect(process.disabled).toBe(true); // no date chosen yet
    fireEvent.change(screen.getByLabelText('Work date'), { target: { value: '2026-03-02' } });
    fireEvent.click(process);

    const status = await screen.findByRole('region', { name: 'Background job status' });
    expect(await within(status).findByText('Attendance processing')).toBeTruthy();
    expect(within(status).getByText('Completed')).toBeTruthy();
    expect(within(status).getByText('Attendance records unchanged').nextSibling?.textContent).toBe('1');
    expect(within(status).getByText('Days a processed payroll used, left as they are').nextSibling?.textContent).toBe('1');

    await waitFor(() => expect(process.disabled).toBe(false));
    fireEvent.click(process);
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2));
    const [first, second] = calls.filter((c) => c.method === 'POST');
    expect(first!.url).toBe('/v1/attendance/processing');
    expect(first!.body).toMatchObject({ workDate: '2026-03-02', idempotencyKey: expect.any(String) });
    // A new request each time: the rerun is a new run, not a replay of the first.
    expect(second!.body!.idempotencyKey).not.toBe(first!.body!.idempotencyKey);
  });

  it('FR-022: a refusal of the route is shown, and one press sends one request', async () => {
    session.permissions = [PROCESS];
    const calls = mockApi({ 'POST /v1/attendance/processing': [403, { error: 'FORBIDDEN', message: 'Not permitted' }] });
    open();
    fireEvent.change(screen.getByLabelText('Work date'), { target: { value: '2026-03-02' } });
    fireEvent.click(screen.getByRole('button', { name: 'Process attendance' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Not permitted');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Background job status' })).toBeNull();
  });
});

// BR-037 "Late punches enter approved open-period amendment processing" (docs/03 I-96 item 2).
describe('late punches on payroll-locked days (BR-037)', () => {
  const LATE = {
    id: 'lp-1',
    employeeId: 'e-1',
    employeeCode: 'SYN1',
    employeeName: 'Synthetic One',
    workDate: '2026-03-02',
    occurredAt: '2026-03-02T03:30:00.000Z',
    direction: 'IN',
    sourceKind: 'BIOMETRIC_API',
    storedAt: '2026-04-03T03:30:00.000Z',
    payrollPeriodCode: '2026-03',
    frozenAt: '2026-04-01T03:30:00.000Z',
    state: 'OPEN',
    resolutionReason: null,
    resolvedAt: null,
    version: 1,
  };

  it('BR-037: the amendment duty sees the open late punches and resolves one with a reason under the version shown', async () => {
    session.permissions = ['attendance.amend.operational'];
    const calls = mockApi({
      'GET /v1/attendance/late-punches': [200, { items: [LATE], total: 1, page: 1, pageSize: 25 }],
      'POST /v1/attendance/late-punches/lp-1/resolve': [200, { id: 'lp-1', state: 'RESOLVED' }],
    });
    open();
    const table = await screen.findByRole('table', { name: 'Late punches on payroll-locked days' });
    expect(within(table).getByText('Synthetic One (SYN1)')).toBeTruthy();
    expect(within(table).getByText(/^In at .*, biometric device$/)).toBeTruthy();
    expect(within(table).getByText('Period 2026-03')).toBeTruthy();
    expect(calls.find((c) => c.url.startsWith('/v1/attendance/late-punches'))!.url).toBe('/v1/attendance/late-punches?state=OPEN&page=1&pageSize=25');

    fireEvent.click(within(table).getByRole('button', { name: 'Resolve SYN1 on 2 Mar 2026' }));
    const form = screen.getByRole('form', { name: 'Resolve SYN1 on 2 Mar 2026' });
    const confirm = within(form).getByRole('button', { name: 'Confirm' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true); // a reason first
    fireEvent.change(within(form).getByLabelText('How it was handled in the open period'), { target: { value: ' Paid through the April run (synthetic) ' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST').map((c) => [c.url, c.body])).toEqual([['/v1/attendance/late-punches/lp-1/resolve', { expectedVersion: 1, reason: 'Paid through the April run (synthetic)' }]]));
    // The queue is read again after the resolution.
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && c.url.startsWith('/v1/attendance/late-punches'))).toHaveLength(2));
  });

  it('BR-037: an empty queue says so, and without the amendment duty the queue is not shown', async () => {
    session.permissions = ['attendance.amend.operational'];
    mockApi({ 'GET /v1/attendance/late-punches': [200, NO_LATE_PUNCHES] });
    open();
    expect(await screen.findByText('No late punch is waiting.')).toBeTruthy();
    cleanup();
    session.permissions = [];
    const calls = mockApi({});
    open();
    expect(screen.queryByText('Late punches on payroll-locked days')).toBeNull();
    expect(calls.some((c) => c.url.startsWith('/v1/attendance/late-punches'))).toBe(false);
  });
});
