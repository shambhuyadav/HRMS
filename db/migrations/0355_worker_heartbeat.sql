-- 0355 The worker's heartbeat (BF-02 and VF-04 of the owner's enhancement tracker of 1 Dec 2026; decided under owner delegation,
-- 6 Nov 2026; docs/03 I-103). Uploads are scanned only by the worker (NFR-S09) and are never served before a CLEAN verdict
-- (FR-106), so a worker that has stopped leaves files waiting safely but without anyone being told. Each worker notes here, at the
-- start of every tick, that it is running; GET /health/worker (apps/api/src/worker/heartbeat.ts) answers 503 when no worker has
-- been seen for a while or an upload has waited too long for its scan, so an outside uptime monitor can alert.
-- One row per worker host (one worker per server, deploy/systemd/hrms-worker.service): the row is replaced, never added to, so the
-- table stays as small as the number of servers. It holds no company data and no person, only a host name and times.
-- To reverse: stop writing it (worker.ts, worker-main.ts) and remove the route, then drop the table; nothing refers to it.
create table worker_heartbeat (
  worker_host  text primary key check (length(worker_host) between 1 and 255),
  last_seen_at timestamptz not null default now()
);
