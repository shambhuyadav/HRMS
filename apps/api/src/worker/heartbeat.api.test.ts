// The worker's heartbeat and GET /health/worker (BF-02 and VF-04 of the owner's enhancement tracker of 1 Dec 2026; docs/03 I-103;
// migration 0355), on the real routes and database, with an app built as a deployment builds it (uploads wait for the worker's scan).
// Scanner doubles only; synthetic data only.
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uniq } from '../../../../db/tests/fixtures.js';
import { buildApp } from '../app.js';
import { devTokenVerifier } from '../auth/tokens.js';
import type { Queryable } from '../db/queryable.js';
import { ASSIGNMENT_HEADER, COMPANY_HEADER } from '../http/context.js';
import { memoryFileStore } from '../storage/files.js';
import { scanDueAttachments, type ScanProvider, scanSettings, type ScanVerdict } from '../storage/scan.js';
import { type Company, type Harness, startHarness, type TestActor, tokenConfig } from '../test/harness.js';
import { recordWorkerHeartbeat, registerWorkerHealth, workerHealth, type WorkerHealthSettings } from './heartbeat.js';

let h: Harness;
let A: Company;
let B: Company;
let hr: TestActor;
let hrB: TestActor;
let employeeA: string;
let employeeB: string;
let app: ReturnType<typeof buildApp>;

const files = memoryFileStore();
const scanner = { answer: (async () => ({ verdict: 'CLEAN' })) as () => Promise<ScanVerdict> };
const provider: ScanProvider = { scan: () => scanner.answer() };
/** The limits in force on the live server (the defaults). */
const DEFAULT_LIMITS: WorkerHealthSettings = { silentAfterMs: 300_000, scanWaitAlertMs: 3_600_000 };
/** Any upload still waiting counts as waiting too long: lets a test see SCANS_WAITING without an hour's wait. */
const NO_WAIT_ALLOWED: WorkerHealthSettings = { silentAfterMs: 300_000, scanWaitAlertMs: 1 };

const health = () => app.inject({ method: 'GET', url: '/health/worker' });
const upload = async (a: TestActor, employee: string) => {
  const res = await app.inject({
    method: 'POST',
    url: `/v1/employees/${employee}/documents`,
    headers: { authorization: `Bearer ${a.token}`, [COMPANY_HEADER]: a.company.id, [ASSIGNMENT_HEADER]: a.assignment },
    payload: { documentType: 'GENERAL', fileName: `${uniq('synthetic-')}.pdf`, contentBase64: Buffer.from(`%PDF-1.4\n% synthetic ${uniq('n')}\n%%EOF\n`).toString('base64') },
  });
  expect(res.statusCode, res.body).toBe(201);
};
/** Lets the clock move past a 1 ms limit. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeAll(async () => {
  h = await startHarness();
  A = await h.makeCompany();
  B = await h.makeCompany();
  const DOCS = ['document.upload.document', 'document.read.document'] as const;
  hr = await h.actor(A, 'HR_ADMINISTRATOR', { extra: [...DOCS] });
  hrB = await h.actor(B, 'HR_ADMINISTRATOR', { extra: [...DOCS] });
  employeeA = (await h.call(hr, 'POST', '/v1/employees', h.newEmployeeBody(A))).json().id;
  employeeB = (await h.call(hrB, 'POST', '/v1/employees', h.newEmployeeBody(B))).json().id;
  app = buildApp({ db: h.pool, verifier: devTokenVerifier(tokenConfig), files, scanner: provider, workerHealth: DEFAULT_LIMITS });
});

afterAll(async () => {
  await app?.close();
  await h?.stop();
});

beforeEach(async () => {
  scanner.answer = async () => ({ verdict: 'CLEAN' });
  await h.db.query(`delete from worker_heartbeat`);
  // Nothing left waiting from an earlier test: scanned clean now.
  await scanDueAttachments(h.pool, files, provider, scanSettings());
});

describe('GET /health/worker (BF-02, VF-04; I-103)', () => {
  it('no worker seen: 503 WORKER_SILENT, without signing in, and the answer says nothing more', async () => {
    const res = await health();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'unavailable', reason: 'WORKER_SILENT' });
  });

  it('a worker seen just now and nothing waiting for its scan: 200 ok', async () => {
    await recordWorkerHeartbeat(h.pool, 'synthetic-host-1');
    const res = await health();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('one row per host, replaced on each tick; a worker unseen for longer than the limit is WORKER_SILENT, any fresh one is enough', async () => {
    await recordWorkerHeartbeat(h.pool, 'synthetic-host-1');
    await recordWorkerHeartbeat(h.pool, 'synthetic-host-1');
    expect((await h.db.query(`select 1 from worker_heartbeat where worker_host = 'synthetic-host-1'`)).rowCount).toBe(1);
    await h.db.query(`update worker_heartbeat set last_seen_at = now() - interval '6 minutes'`);
    expect(await workerHealth(h.pool, DEFAULT_LIMITS)).toEqual({ status: 'UNAVAILABLE', reason: 'WORKER_SILENT' });
    await recordWorkerHeartbeat(h.pool, 'synthetic-host-2');
    expect(await workerHealth(h.pool, DEFAULT_LIMITS)).toEqual({ status: 'OK' });
  });

  it('an upload waiting longer than the limit: SCANS_WAITING; once the worker scans it, ok again', async () => {
    await recordWorkerHeartbeat(h.pool, 'synthetic-host-1');
    await upload(hr, employeeA);
    // Just uploaded: well within the hour the live server allows.
    expect(await workerHealth(h.pool, DEFAULT_LIMITS)).toEqual({ status: 'OK' });
    await pause();
    expect(await workerHealth(h.pool, NO_WAIT_ALLOWED)).toEqual({ status: 'UNAVAILABLE', reason: 'SCANS_WAITING' });
    expect(await scanDueAttachments(h.pool, files, provider, scanSettings())).toMatchObject({ clean: 1 });
    expect(await workerHealth(h.pool, NO_WAIT_ALLOWED)).toEqual({ status: 'OK' });
  });

  it('a file whose attempts ran out is not waiting (an administrator requeues it, I-84 item 8), nor is a file of an inactive company', async () => {
    await recordWorkerHeartbeat(h.pool, 'synthetic-host-1');
    await upload(hr, employeeA);
    scanner.answer = async () => ({ verdict: 'ERROR' });
    expect(await scanDueAttachments(h.pool, files, provider, { ...scanSettings(), maxAttempts: 1 })).toMatchObject({ failed: 1 });
    await pause();
    expect(await workerHealth(h.pool, NO_WAIT_ALLOWED)).toEqual({ status: 'OK' });
    await upload(hrB, employeeB);
    await h.db.query(`update company set active = false where id = $1`, [B.id]);
    await pause();
    expect(await workerHealth(h.pool, NO_WAIT_ALLOWED)).toEqual({ status: 'OK' });
    await h.db.query(`update company set active = true where id = $1`, [B.id]);
    expect(await workerHealth(h.pool, NO_WAIT_ALLOWED)).toEqual({ status: 'UNAVAILABLE', reason: 'SCANS_WAITING' });
  });

  it('a database that cannot answer: 503 with no reason at all', async () => {
    const broken: Queryable = { query: () => Promise.reject(new Error('synthetic: connection refused')) } as unknown as Queryable;
    const bare = Fastify();
    registerWorkerHealth(bare, broken, DEFAULT_LIMITS);
    const res = await bare.inject({ method: 'GET', url: '/health/worker' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'unavailable' });
    await bare.close();
  });
});
