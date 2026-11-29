// The scheduled biometric fetch, driven through the worker's own entry point (runScheduledJobs, as worker.ts ticks it) with a fake
// provider standing in for real devices (FR-088 "scheduled ... fetch"; BR-037; DF09 "fetches every 15 minutes and performs a nightly
// 7-day lookback at 02:00 company local time ... Failed fetch never marks an employee absent"). No external service is contacted.
// Synthetic data only. Company time is Asia/Kolkata (UTC+05:30); 2026-03-02 and 2026-03-09 are Mondays.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_ACTOR_ID } from '../audit/actors.js';
import type { PermissionKey } from '../modules/access/baseline.js';
import type { BiometricProvider } from '../modules/biometric/sync.js';
import { type Company, type Harness, startHarness, type TestActor } from '../test/harness.js';
import { runScheduledJobs, type SchedulerDeps } from './scheduler.js';

const DUTIES: PermissionKey[] = ['biometric.profile_manage.operational', 'biometric.mapping_manage.operational', 'biometric.employee_link_manage.operational', 'biometric.sync_run.operational'];
const FIELDS = [
  { sourcePath: 'emp', targetField: 'EMPLOYEE_KEY', transformCode: 'TRIM', required: true },
  { sourcePath: 'ts', targetField: 'PUNCH_INSTANT', transformCode: 'PARSE_INSTANT', required: true },
  { sourcePath: 'dir', targetField: 'DIRECTION', transformCode: 'UPPER', required: true },
  { sourcePath: 'id', targetField: 'EVENT_KEY', transformCode: 'IDENTITY', required: true },
];
const record = (emp: string, ts: string, dir: string, id: string) => ({ emp, ts, dir, id });
/** One day of lookback for the 15-minute fetch: a profile never synced fetches from this far back (DF09 "bounded lookback"). */
const ONE_DAY_MINUTES = 1440;
/** The scheduler's 15-minute slot (DF09). */
const SLOT_MS = 15 * 60_000;
/** Retries without waiting, so a failing provider's three attempts take no test time; the worker waits DF09's 1, 5 and 15 minutes. */
const NO_WAIT_RETRIES = [0, 0];

/** Pages addressed by cursor (null is page 0, 'p1' page 1, ...); every call is counted. `down` makes every call fail. */
class FakeProvider implements BiometricProvider {
  calls = 0;
  down = false;
  constructor(private readonly pages: unknown[][]) {}
  async fetchPage({ cursor }: { cursor: string | null }) {
    this.calls++;
    if (this.down) throw new Error('provider unavailable');
    const index = cursor ? Number(cursor.slice(1)) : 0;
    return { records: this.pages[index] ?? [], nextCursor: index + 1 < this.pages.length ? `p${index + 1}` : null };
  }
}

describe('the scheduled biometric fetch (FR-088; BR-037; DF09)', () => {
  let h: Harness;
  let A: Company;
  let admin: TestActor;
  let admin2: TestActor;
  let hr: TestActor;
  let shiftId: string;

  const worker = async () => {
    const e = (await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A))).json();
    await h.setStatus(A, e.id, 'ACTIVE_CONFIRMED');
    await h.call(hr, 'POST', `/v1/employees/${e.id}/shift`, { shiftId, effectiveFrom: '2026-01-05' });
    return e.id as string;
  };
  /** An active profile with an approved, previewed mapping revision (BR-035) and one employee link. */
  const activeProfile = async (code: string, deviceKey: string, employeeId: string) => {
    const p = await h.call(admin, 'POST', '/v1/biometric/profiles', {
      code,
      name: `${code} devices`,
      requestConfigReference: `secret-store://biometric/${code}/request`,
      authReference: `secret-store://biometric/${code}/credential`,
      providerTimezone: 'Asia/Kolkata',
      paginationMode: 'CURSOR',
      scheduleReference: 'every-15-minutes',
      lookbackMinutes: ONE_DAY_MINUTES,
    });
    expect(p.statusCode, p.body).toBe(201);
    const id = p.json().id as string;
    const m = await h.call(admin, 'POST', `/v1/biometric/profiles/${id}/mappings`, { dedupeStrategy: 'PROVIDER_EVENT_KEY', timestampRule: 'ISO_WITH_OFFSET', effectiveFrom: '2026-01-01T00:00:00Z', fields: FIELDS });
    const mappingId = m.json().mappingRevisionId as string;
    const sample = record('SAMPLE-1', '2026-03-02T09:00:00+05:30', 'in', 'sample-1');
    expect((await h.call(admin, 'POST', `/v1/biometric/mappings/${mappingId}/preview`, { records: [sample] })).json().passed).toBe(true);
    expect((await h.call(admin2, 'POST', `/v1/biometric/mappings/${mappingId}/approve`)).statusCode).toBe(200);
    expect((await h.call(admin, 'POST', `/v1/biometric/profiles/${id}/activate`)).statusCode).toBe(200);
    expect((await h.call(admin, 'POST', `/v1/biometric/profiles/${id}/links`, { externalEmployeeKey: deviceKey, employeeId, effectiveFrom: '2026-01-01T00:00:00Z' })).statusCode).toBe(201);
    return id;
  };
  /** The worker's own dependencies (worker.ts): the system actor, and the provider adapters registered by profile code. */
  const deps = (providers: [string, BiometricProvider][]): SchedulerDeps => ({ db: h.pool, providers: new Map(providers), systemUserId: SYSTEM_ACTOR_ID, biometricRetryDelaysMs: NO_WAIT_RETRIES });
  const runsOf = (profileId: string) =>
    h.db.query<{ state: string; failure_code: string | null; accepted: number; duplicates: number; created_by: string }>(
      `select state, failure_code, accepted_count as accepted, duplicate_count as duplicates, created_by from biometric_sync_run where profile_id = $1 order by started_at`,
      [profileId],
    );
  const punchesOf = async (employeeId: string) => (await h.one<{ n: number }>(`select count(*)::int as n from attendance_punch where employee_id = $1`, [employeeId])).n;
  const dayOf = async (employeeId: string, day: string) => {
    await h.runBulkJob(hr, '/v1/attendance/processing', { workDate: day });
    return (await h.call(hr, 'GET', `/v1/employees/${employeeId}/attendance?from=${day}&to=${day}`)).json().items[0];
  };

  beforeAll(async () => {
    h = await startHarness();
    A = await h.makeCompany();
    admin = await h.actor(A, 'SYSTEM_ADMINISTRATOR', { extra: DUTIES });
    admin2 = await h.actor(A, 'SYSTEM_ADMINISTRATOR', { extra: DUTIES });
    hr = await h.actor(A, 'HR_ADMINISTRATOR');
    // 09:00 to 18:00 with a 4-hour capture buffer either side and no break.
    shiftId = (await h.call(hr, 'POST', '/v1/shifts', { code: 'DAY', name: 'Day', inTime: '09:00', outTime: '18:00', bufferMinutes: 240, breaks: [] })).json().id;
    const policy = (await h.call(hr, 'GET', '/v1/attendance/policies')).json().items[0];
    expect((await h.call(hr, 'POST', `/v1/attendance/policies/${policy.id}/activate`, { expectedVersion: policy.version })).statusCode).toBe(200);
  });

  afterAll(async () => {
    await h?.stop();
  });

  it('FR-088, BR-037: a scheduled fetch stores each punch once; the same slot, two workers ticking together and a later replay add none', async () => {
    const employeeId = await worker();
    const provider = new FakeProvider([[record('W-1', '2026-03-02T09:00:00+05:30', 'in', 'w1-in')], [record('W-1', '2026-03-02T18:00:00+05:30', 'out', 'w1-out')]]);
    const profileId = await activeProfile('SCHED', 'W-1', employeeId);
    const label = 'BIOMETRIC:SCHED';
    // 00:30 on 3 March, company time: the 15-minute fetch is due, the nightly lookback (from 02:00) is not.
    const first = new Date('2026-03-02T19:00:00Z');

    const tick = await runScheduledJobs(deps([['SCHED', provider]]), first);
    expect(tick.ran).toContain(label);
    expect(tick.ran).not.toContain('BIOMETRIC_LOOKBACK:SCHED');
    expect(provider.calls).toBe(2); // both pages
    expect((await runsOf(profileId)).rows).toEqual([{ state: 'COMPLETED', failure_code: null, accepted: 2, duplicates: 0, created_by: SYSTEM_ACTOR_ID }]);
    expect(await punchesOf(employeeId)).toBe(2);
    expect((await h.one<{ synced: Date }>(`select synced_until as synced from biometric_profile where id = $1`, [profileId])).synced.toISOString()).toBe(first.toISOString());

    // A later tick in the same slot finds the run claimed and fetches nothing.
    expect((await runScheduledJobs(deps([['SCHED', provider]]), new Date(first.getTime() + 60_000))).ran).not.toContain(label);
    expect(provider.calls).toBe(2);

    // The next slot, ticked by two workers at once: one of them runs it, and the provider's overlapping answer is all duplicates.
    const next = new Date(first.getTime() + SLOT_MS);
    const both = await Promise.all([runScheduledJobs(deps([['SCHED', provider]]), next), runScheduledJobs(deps([['SCHED', provider]]), next)]);
    expect(both.filter((t) => t.ran.includes(label))).toHaveLength(1);
    expect(provider.calls).toBe(4);
    expect((await runsOf(profileId)).rows.map((r) => [r.state, r.accepted, r.duplicates])).toEqual([
      ['COMPLETED', 2, 0],
      ['COMPLETED', 0, 2],
    ]);
    expect(await punchesOf(employeeId)).toBe(2);

    // From 02:00 company time the nightly 7-day lookback replays the week once that day; it adds no punch either.
    const night = new Date('2026-03-02T20:31:00Z');
    expect((await runScheduledJobs(deps([['SCHED', provider]]), night)).ran).toEqual(expect.arrayContaining([label, 'BIOMETRIC_LOOKBACK:SCHED']));
    expect((await runScheduledJobs(deps([['SCHED', provider]]), new Date(night.getTime() + SLOT_MS))).ran).not.toContain('BIOMETRIC_LOOKBACK:SCHED');
    expect(await punchesOf(employeeId)).toBe(2);
    expect((await runsOf(profileId)).rows.every((r) => r.state === 'COMPLETED')).toBe(true);

    // What the fetch stored is the day's evidence: in at 09:00 and out at 18:00 make a present day.
    expect(await dayOf(employeeId, '2026-03-02')).toMatchObject({ status: 'PRESENT', workedMinutes: 540 });
  });

  it('FR-088, DF09: a failed scheduled fetch is retried within its bound, tells support, and never turns missing punches into absence', async () => {
    const employeeId = await worker();
    const provider = new FakeProvider([[]]);
    provider.down = true;
    const profileId = await activeProfile('DOWN', 'W-2', employeeId);
    // 00:30 on 10 March: the fetch window is the day before, which covers 9 March's capture window (05:00 to 22:00 company time).
    const failed = new Date('2026-03-09T19:00:00Z');

    expect((await runScheduledJobs(deps([['DOWN', provider]]), failed)).ran).toContain('BIOMETRIC:DOWN');
    expect(provider.calls).toBe(NO_WAIT_RETRIES.length + 1); // the first attempt and its bounded retries
    expect((await runsOf(profileId)).rows).toMatchObject([{ state: 'FAILED', failure_code: 'FETCH_FAILED', accepted: 0 }]);
    expect((await h.one<{ synced: Date | null }>(`select synced_until as synced from biometric_profile where id = $1`, [profileId])).synced).toBeNull();
    const notices = await h.one<{ n: number }>(`select count(*)::int as n from outbox_event where company_id = $1 and topic = 'biometric.sync_failed'`, [A.id]);
    expect(notices.n).toBe(1);

    // The source was unavailable for the day, so the day is an exception to review, not an absence.
    expect(await dayOf(employeeId, '2026-03-09')).toMatchObject({ status: 'EXCEPTION', exceptionCode: 'PUNCH_SOURCE_UNAVAILABLE' });

    // Once a later scheduled fetch completes over the whole capture window and finds nothing, the day is evaluated as usual.
    provider.down = false;
    expect((await runScheduledJobs(deps([['DOWN', provider]]), new Date(failed.getTime() + SLOT_MS))).ran).toContain('BIOMETRIC:DOWN');
    expect((await runsOf(profileId)).rows.map((r) => r.state)).toEqual(['FAILED', 'COMPLETED']);
    expect(await dayOf(employeeId, '2026-03-09')).toMatchObject({ status: 'ABSENT', exceptionCode: null });
    expect(await punchesOf(employeeId)).toBe(0);
  });

  it('FR-088: a profile without a registered provider adapter, or a disabled one, is never fetched (DF13)', async () => {
    const employeeId = await worker();
    const provider = new FakeProvider([[record('W-3', '2026-03-02T09:00:00+05:30', 'in', 'w3-in')]]);
    const profileId = await activeProfile('IDLE', 'W-3', employeeId);
    const at = new Date('2026-03-16T19:00:00Z');
    expect((await runScheduledJobs(deps([]), at)).ran).not.toContain('BIOMETRIC:IDLE');
    const version = (await h.one<{ version: number }>(`select version from biometric_profile where id = $1`, [profileId])).version;
    expect((await h.call(admin, 'POST', `/v1/biometric/profiles/${profileId}/disable`, { reason: 'Device retired (synthetic)', expectedVersion: version })).statusCode).toBe(200);
    expect((await runScheduledJobs(deps([['IDLE', provider]]), new Date(at.getTime() + SLOT_MS))).ran).not.toContain('BIOMETRIC:IDLE');
    expect(provider.calls).toBe(0);
    expect((await runsOf(profileId)).rows).toEqual([]);
  });
});
