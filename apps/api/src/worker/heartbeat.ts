// The worker's heartbeat and the health check built on it (BF-02 and VF-04 of the owner's enhancement tracker of 1 Dec 2026;
// decided under owner delegation, 6 Nov 2026; docs/03 I-103; migration 0355).
//
// Uploads are scanned only by the worker (NFR-S09) and a file is never served before the scanner releases it (FR-106), so when the
// worker stops, or the scanner stops answering, files wait safely but nobody is told. Each worker notes at the start of every tick
// that it is running (recordWorkerHeartbeat), and GET /health/worker answers 503 when
//   WORKER_SILENT  no worker has been seen for WORKER_SILENT_AFTER_MS (5 minutes: ten missed ticks of 30 seconds), or
//   SCANS_WAITING  an upload of an active company has waited longer than SCAN_WAIT_ALERT_MS (an hour) for its scan.
// A file whose attempts ran out is not "waiting": it is unreleased for good until an administrator requeues it (I-84 item 8,
// storage/scan-failures.ts), and its uploader has been told. A requeued file counts from its upload, so a large requeue can show as
// SCANS_WAITING until the worker reaches it. Neither limit is measured; both are starting values (G4).
// Like /ready, the answer holds no data: a status, and on 503 one reason word. It is meant for an outside uptime monitor (EN-06),
// which nginx lets reach this one path (deploy/nginx/hrms-site.conf).
import { hostname } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { positiveIntFromEnv } from '../db/budget.js';
import type { Queryable } from '../db/queryable.js';

export interface WorkerHealthSettings {
  /** No worker seen for longer than this: no worker is running (WORKER_SILENT_AFTER_MS). */
  silentAfterMs: number;
  /** An upload waiting longer than this for its scan: scanning is not getting through (SCAN_WAIT_ALERT_MS). */
  scanWaitAlertMs: number;
}

export const workerHealthSettings = (): WorkerHealthSettings => ({
  silentAfterMs: positiveIntFromEnv('WORKER_SILENT_AFTER_MS') ?? 300_000,
  scanWaitAlertMs: positiveIntFromEnv('SCAN_WAIT_ALERT_MS') ?? 3_600_000,
});

/** The longest host name the table keeps (its check). */
const MAX_HOST_LENGTH = 255;

/** Notes that the worker on this host is running: one row per host, replaced on every tick. */
export async function recordWorkerHeartbeat(db: Queryable, host: string = hostname()): Promise<void> {
  await db.query(
    `insert into worker_heartbeat (worker_host, last_seen_at) values ($1, now())
     on conflict (worker_host) do update set last_seen_at = excluded.last_seen_at`,
    [host.slice(0, MAX_HOST_LENGTH) || 'unknown-host'],
  );
}

export type WorkerHealth = { status: 'OK' } | { status: 'UNAVAILABLE'; reason: 'WORKER_SILENT' | 'SCANS_WAITING' };

/** Whether a worker is running and scans are getting through, by the two limits. */
export async function workerHealth(db: Queryable, settings: WorkerHealthSettings = workerHealthSettings()): Promise<WorkerHealth> {
  const { silent, waiting } = (
    await db.query<{ silent: boolean; waiting: boolean }>(
      `select coalesce((select max(last_seen_at) from worker_heartbeat) < now() - make_interval(secs => $1::double precision / 1000), true) as silent,
              exists (select 1 from attachment a
                       where a.scan_state = 'PENDING_SCAN' and a.scan_failed_at is null
                         and a.created_at < now() - make_interval(secs => $2::double precision / 1000)
                         and exists (select 1 from company c where c.id = a.company_id and c.active)) as waiting`,
      [settings.silentAfterMs, settings.scanWaitAlertMs],
    )
  ).rows[0]!;
  if (silent) return { status: 'UNAVAILABLE', reason: 'WORKER_SILENT' };
  if (waiting) return { status: 'UNAVAILABLE', reason: 'SCANS_WAITING' };
  return { status: 'OK' };
}

/** GET /health/worker: 200 {status: 'ok'}, or 503 with a reason word; 503 {status: 'unavailable'} alone when the database cannot say. */
export function registerWorkerHealth(app: FastifyInstance, db: Queryable, settings?: WorkerHealthSettings): void {
  app.get('/health/worker', async (_request, reply) => {
    try {
      const health = await workerHealth(db, settings);
      if (health.status === 'OK') return { status: 'ok' };
      reply.status(503);
      return { status: 'unavailable', reason: health.reason };
    } catch {
      reply.status(503);
      return { status: 'unavailable' };
    }
  });
}
