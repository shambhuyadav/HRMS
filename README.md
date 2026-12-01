# HRMS (BRD v8.2 target implementation)

Synthetic data only. A test deployment runs on the owner's server (not production-ready: the go-live items in
[Project.MD](Project.MD) section 7 are open; its address is there, not in the shared files). Planning and evidence live in [docs/](docs/00_README.md); the server manual is
[deploy/README.md](deploy/README.md).

## Run locally (no Docker needed)

```powershell
npm install
$env:DEV_DB_PASSWORD = 'replace-with-a-local-password'   # your own; set only when .dev-pg is first created
npm run db:dev                      # terminal 1: embedded PostgreSQL on 127.0.0.1:54329 (data in .dev-pg/)

$env:DATABASE_URL = 'postgres://hrms:replace-with-a-local-password@127.0.0.1:54329/hrms_dev'   # the same password
$env:DEV_TOKEN_SECRET = 'replace-with-a-local-random-string-of-32-plus-chars'
npm run db:seed                     # migrate + seed the synthetic DEMO company (idempotent)
npm run dev:api                     # terminal 2: API on http://127.0.0.1:3000
npm run dev:web                     # terminal 3: web app on http://localhost:5173
```

The seed prints the accounts. Sign in with an account key (development sign-in only):

| Account | What to try |
|---|---|
| `employee@demo.test` | Dashboard, leave balances and requests, expense claims, notifications |
| `manager@demo.test` | Choose *Reporting Manager*: My Team, team dashboard, leave decisions; or *Employee* for own requests |
| `hr.admin@demo.test` | Employees, reports, confirmation decisions (HR fallback reviewer) |
| `finance@demo.test` | Finance-duty Admin context: expense decisions and payments |
| `sys.admin@demo.test` | Access administration, delivery log |

Optional: `npm run dev:worker` runs the scheduler, acting as the seeded system account: notifications, reports, reminders, celebrations, effective-dated private profile changes, upload scans and the daily jobs of active modules (`apps/api/src/modules/jobs-registry.ts`). Uploads are never scanned in the request, so without the worker they stay `PENDING_SCAN`: the screens say "waiting for the malware scan", and a file is never served until the scan releases it.

Everything in this section is for one computer. `npm run db:dev` uses `embedded-postgres`, which publishes only beta-numbered builds (its newest is one too); it is a development dependency for local runs and tests and never reaches a server, where the system PostgreSQL runs. `npm run db:up` (Docker) publishes the database on 127.0.0.1 only, without TLS: never point a shared environment at it. To see slow statements while developing, set `SLOW_QUERY_MS=200` (off by default outside production, where it is 500).

## Configuration (development defaults; production must set its own)

| Variable | Purpose | Development | Production |
|---|---|---|---|
| `HRMS_FIELD_KEYS` | `id:base64key[,id:key]` for sealing private profile values (ADR-11); the first key seals | built-in development key | required (start-up fails without it) |
| scanner (code: `AppDependencies.scanner`) | malware scanner for uploads (ADR-12) | synthetic scanner (flags the EICAR test string only) | required |
| `FILE_STORE_DIR` | local file store for uploads | `.dev-files` | an S3-compatible store (ADR-07) |
| `DB_POOL_MAX`, `DB_STATEMENT_TIMEOUT_MS`, `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, `DB_CONNECTION_TIMEOUT_MS` | per-process database budgets (ADR-14) | 10, 15000, 30000, 10000 | sized per serving unit after measurement |

`/health` is liveness, `/ready` checks the database, and `/health/worker` answers 503 when no worker has ticked lately or an upload has waited too long for its scan (for an uptime monitor; `apps/api/src/worker/heartbeat.ts`); every response carries `x-request-id`.

## Security in production (already in place)

| Concern | What the code and server do | Where |
|---|---|---|
| Development sign-in and settings | `server.ts` (account-key sign-in, `DEV_TOKEN_SECRET`, `HRMS_DEV_IDENTITY`) refuses to start with `NODE_ENV=production`; the production entry point `main.ts` reads none of them and refuses a session secret that is short, an example value or the development secret | `apps/api/src/server.ts`, `main.ts`, `config.ts` |
| Brute force on sign-in | per-address limits in nginx (sign-in 20 a minute, provider login 60 a minute, API 20 a second) and Keycloak's lockout after 5 failed passwords (up to 15 minutes) in both realms | `deploy/nginx/`, `deploy/keycloak/` |
| Metrics | `GET /internal/metrics` does not exist unless `HRMS_METRICS_TOKEN` holds 32+ characters, and then answers only that bearer token | `apps/api/src/http/metrics.ts` |
| API description | `/docs` is off in production unless asked for, and nginx forwards only `/v1` and the sign-in paths | `apps/api/src/http/api-docs.ts` |
| Uploads | never scanned in the request and never served until the malware scan releases them; a scan that keeps failing stays unreleased and is requeued by an administrator; `/health/worker` shows when the worker has stopped or scans are late | `apps/api/src/storage/`, `apps/api/src/worker/heartbeat.ts` |
| Listening and accounts | the API listens on 127.0.0.1 behind nginx; the API and worker run as the `hrms` user; secrets sit under `/etc/hrms`, readable by root alone or, for the services' own settings, by root and the `hrms` group | `deploy/systemd/`, `deploy/scripts/setup-server.sh` |

## Building a module alongside others (ADR-10)

A business module declares its grants, routes, notifications and dashboard classification in `apps/api/src/modules/<module>/registration.ts`. While it is being built it stays `active: false` and its migration is `NNNN_name.draft.sql`; run its tests with both switches, for example:

```powershell
$env:HRMS_DRAFT_MIGRATIONS = '0049_assets.draft.sql'; $env:HRMS_DRAFT_MODULES = 'assets'; npx vitest run apps/api/src/modules/assets/
```

Rename the migration to `.sql` and set `active: true` in one step once its tests pass. Both switches are refused in production. The full steps, with a worked example, are in [docs/module-authoring.md](docs/module-authoring.md).

## Tests

```powershell
npm test            # API + database suite (embedded PostgreSQL, cloned per test file) and web tests
npm run typecheck   # API and web
```

## Before go-live

`npm run db:check-go-live` looks for stored rows the database guards cannot see until their next write: a transaction and its root apart, rows a migration kept when a new key could not be validated, rows from before a guard on new rows, and missing or unrecorded creators. It only reads, in one read-only transaction, and prints counts and row ids, never a value from a row. Its only input is `HRMS_CHECK_DATABASE_URL`; `DATABASE_URL` is never used as the target, and it refuses the development database. Exit code 0 means nothing to report, 1 something to report, 2 that it could not run. What a reported row should have said is a question for the owner of that record: the check corrects nothing.

The acceptance registers in [docs/registers/](docs/registers/README.md) are generated from a full test run by `db/registers/generate.ts`.
