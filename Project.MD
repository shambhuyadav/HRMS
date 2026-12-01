# HRMS — project handover (read this first)

Last updated: **1 Dec 2026**. This file lets work carry on from another computer, or in a new Claude Code session, without starting
over. It holds no passwords, keys or private links; those stay where this file says they are.

> **For Claude Code on a new computer:** read this whole file before doing anything. Then read `deploy/README.md` before any server
> work. The rules in section 8 are the owner's standing instructions.

---

## 1. What this is and where it stands

- An HR management system built to the BRD **v8.2** (8 Oct 2026), the only requirements source:
  `docs/source/HRMS_AI_Developer_Master_Prompt_v8.2.md` (SHA-256 starts `ac183bea8a3bac93`). The owner calls it "BRD Version 3" or
  "(3).md"; the "(3)" is only a download number. Never use the older 6.1 / 7.0 / 7.1 copies.
- **Live:** https://hrstop.duckdns.org, running **release 26**, installed 2 Dec 2026 (about 01:25 IST), on the owner's instruction
  ("after test complete … deploy to server"). It was packaged from the working tree on top of commit `269e8e0` ("my 23th
  commit") with uncommitted changes (tree `b0aad6bacf15`), as release 18 was: **commit the working tree** so GitHub matches it.
  Rollback copy on the server: release 25 (`5bf77c0`), but release 26 added migration 0355, so going back means restoring the
  database backup taken just before it (`/var/backups/hrms/*-20261201T194825Z*`) and putting back the earlier nginx snippet
  (`/root/hrms-site.conf.before-r26`).
- **Release 24** fixed the 26 code gaps of the 28 Nov BRD test report (decisions I-90, I-93 to I-98 in `docs/03`; migrations
  0320–0345). Report: `docs/test-reports/HRMS_Test_Report_2026-11-30.xlsx`.
- **Release 25** (commits `3a00a40` and `5bf77c0`) holds the follow-ups to release 24:
  - the employee's own profile change request now covers the work phone extension (I-100, migration 0350; it replaces the other
    session's draft 0246);
  - payroll hold escalations count business days on the employee's location calendar, so holidays are skipped (I-99);
  - the due date of a final expense decision counts business days on the claimant's location calendar too (I-101);
  - the pre-go-live check reports confirmations dated before joining (the 0345 rule) and approved arrears cases whose salary has
    no monthly components (the 0336 rule); it now needs a database at 0345 or later;
  - register row I-92 (the dashboard figures of 0245) was reconstructed.

  Known limit: migration 0336 cannot upgrade a database that already holds arrears cases. No database in use is affected: live
  passed 0336 holding none, and a new database starts empty (docs/08 Run 38).
- **Release 26** (2 Dec 2026) holds:
  - My profile, My attendance and Expenses, opened in a role that leaves the person's own record out (a manager's team scope), say
    where the own record is and offer Switch role, as the Leave page does, instead of "Resource not found" (docs/08 Run 40);
  - the owner's enhancement tracker of 1 Dec 2026 (28 items), checked against the code (docs/03 I-102, docs/08 Run 41): the local
    database port and health check, the runtime packages (`pg`, `tsx`), a production check refusing an example or development
    session secret, the README (its "Not deployed anywhere" was stale) with the security controls already in place, and
    `docs/module-authoring.md` (8 items); 8 were already handled in the code, 3 were not taken as written (I-102 says why), and 9
    are the owner's, mostly those in section 7;
  - the worker health check (owner's choice; docs/03 I-103): the worker notes each tick in `worker_heartbeat` (migration 0355), and
    `GET /health/worker` answers 503 when no worker has ticked for 5 minutes or an upload has waited over an hour for its malware
    scan. nginx forwards that path: only `hrms-site.conf` changed in `deploy/`, so the deploy installed that one snippet, as
    `setup-server.sh` does (`nginx -t`, then reload), instead of re-running the whole setup;
  - two tests fixed that had hard-coded November 2026 as the current month for a loan instalment and failed once December came
    (docs/08 Run 43).
- **Health on 2 Dec 2026 after release 26:** all services active, `/ready` 200, `/health/worker` 200 on the server and the public
  address (worker seen seconds before), migration 0355 applied (188 in all), no API or worker error lines, live web files identical
  to the build that passed the browser check, duty refresh dry run empty (docs/08 Run 43). Sign-in was not re-checked, since
  nothing in it changed; `verify-sign-in.mjs` passed 10 of 10 after release 24.
- **Not production-ready yet.** It runs fine, but the go-live items in section 7 are still open.

### What's in the code

| Part | Where | Notes |
|---|---|---|
| API (Node.js 22, TypeScript, Fastify) | `apps/api/src` | `main.ts` = production start, `server.ts` = development. One folder per HR area in `modules/` (payroll, leave, attendance, hiring, appraisal, expense, …); `routes.ts` in each = its endpoints |
| Worker (scheduler, upload scans) | `apps/api/src/worker*` | `hrms-worker.service` on the server |
| Web app (React 18, Vite, Tailwind 4, shadcn/ui) | `apps/web/src` | `pages/` = screens, `api.ts` = calls to the API. Red HRMS brand kept |
| Database (PostgreSQL 16) | `db/migrations` | 188 migration files (numbered up to 0355, no drafts; all applied on live), applied in order, checksummed once applied (never edit an applied one) |
| Deployment | `deploy/` | scripts, nginx, systemd units, Keycloak theme and realm. **`deploy/README.md` is the server manual** |
| Planning and evidence | `docs/` | `00_README.md` index; `10_owner_decisions.md` = what's still open for the owner; `08_verification_log.md` |

`README.md` explains how to run it locally. Its line "Not deployed anywhere" is from before the first deploy on 9 Nov 2026.

### Test counts at the last full runs

- API, database and load smoke (`npx vitest run apps/api db load`): 333 files, 3,796 passed, plus 1 known skip (2 Dec, release 26;
  the two date-dependent loan tests failed in the run and passed after their fix). About 60 minutes on 3 workers with 3 GB free.
- Web: 1,526 of 1,526 in 88 files (1 Dec, release 26).
- In a browser (local copy of the release 26 package, synthetic data, real worker): 18 of 18 workflow steps and 1,008 screens of 7
  roles with no errors; every screen compared with release 25's run, and only the three intended ones changed (2 Dec).
- Type check and lint are clean. The production entry points start from a runtime-only install (`npm ci --omit=dev`).

---

## 2. Setting up a new computer

**Not in git (copy these yourself, by USB or another private route, never email or chat):**

1. The server SSH key, `D:\Oracle server\ssh-key-2026-11-03.key`. It is a PuTTY PPK file with no passphrase, so treat it like a
   password. Keep it at the same path if you can: the commands below use it.
2. Later, once off-server backups are set up: the backup private key (`hrms-backup-key.txt`) and a second copy of it.

**Install:**

- Git for Windows (gives Git Bash).
- Node.js 22 or newer.
- PuTTY (for `plink.exe` and `pscp.exe`; OpenSSH can't read this key).
- VS Code with the Claude Code extension.

**Then:**

```powershell
git clone https://github.com/shambhuyadav/HRMS.git D:\HRMS
cd D:\HRMS
npm install
```

To run it locally (a development database of your own, synthetic data), follow `README.md` "Run locally". The local database
(`.dev-pg/`) is not in git, so each computer makes its own.

**First message to Claude on the new computer:** "Read Project.MD and continue."

---

## 3. The live server

| | |
|---|---|
| Address | https://hrstop.duckdns.org (Let's Encrypt certificate, renewed by certbot; the bare IP redirects here) |
| Server | Oracle Cloud free VM.Standard.E2.1.Micro, ap-mumbai-1, IP 92.4.83.167, Ubuntu 24.04, **1 GB RAM** plus 4 GB swap |
| Login | user `ubuntu`, the PuTTY key above |
| Everything lives in | `/var/www/html/HRMS` (code, `public/` = the web files nginx serves, `.previous/` = the release before, for rollback) |
| Settings | `/etc/hrms/hrms.env` (root only). Database `hrms` (use `sudo -u postgres psql hrms`) |
| Services | `nginx`, `postgresql`, `hrms-api`, `hrms-worker`, `hrms-keycloak` (Keycloak 26.8.2 in Docker, at `/kc`), `clamav-daemon` |
| First passwords | `/root/hrms-initial-passwords.txt` and `/root/hrms-test-passwords.txt` (root only) |

Connect from Git Bash:

```bash
PL="/c/Program Files/PuTTY/plink.exe"
K="D:/Oracle server/ssh-key-2026-11-03.key"
H="SHA256:iBOHtAN/noGmtnuD8ZsuBbPuY96CMcCP5LAwnsEy5MM"
"$PL" -batch -i "$K" -hostkey "$H" ubuntu@92.4.83.167 "cat /var/www/html/HRMS/RELEASE; systemctl is-active hrms-api hrms-worker nginx hrms-keycloak"
```

`RELEASE` on the server names the commit that is live and says whether uncommitted changes were included.

### Nightly jobs (India time)

| Job | When | What |
|---|---|---|
| `hrms-backup.timer` | about 07:00 (01:30 server time; the server runs on UTC) | both databases, uploaded files and `/etc/hrms` to `/var/backups/hrms`, kept 14 days |
| `hrms-virus-signatures.timer` | about 02:30 | ClamAV signature update; the scanner reloads about an hour later, about 5 minutes (moved off the daytime in release 22; `clamav-freshclam` is disabled on purpose) |
| `certbot.timer` | twice a day | certificate renewal |

### Things to know about this small server

- After a server restart, the site is back in about 3 minutes, but **sign-in and the API take about 10 minutes**, because Keycloak
  starts slowly. The API waits up to 10 minutes for it (release 23).
- A Keycloak restart takes about 5 minutes.
- Any change to the sign-in setup must be followed by `deploy/scripts/verify-sign-in.mjs`.

---

## 4. Release history

| Release | Date | Commit | What changed |
|---|---|---|---|
| 1–16 | 9–19 Nov | up to `7ef0e06` | first deploy, then features, UI fixes and the code revamp (behaviour unchanged) |
| 17 | 20 Nov | `15ab437` | UI redesign: home charts, profile header, step-by-step forms, dark theme, phone bottom bar |
| 18 | 22 Nov | committed later as `e72f057` | whole web app moved to shadcn/ui, plus the accessibility pass |
| 19 | 23 Nov | `abe51e8` | full shadcn look (zinc neutrals, red brand kept) |
| 20 | 23 Nov | `abe51e8` + theme | sign-in page (Keycloak theme) in the same look |
| 21 | 23 Nov | `67e061a` | FR-096: role scope always visible in the top bar (company name hides below 1180 px wide) |
| 22 | 23 Nov | `64fec6d` | bug fixes: user-account screens get a longer time limit (Keycloak is slow), no false error logs after a timeout; virus-signature update moved to the night |
| 23 | 23 Nov | `175c948` | API waits up to 10 minutes for sign-in after a restart; off-server backup script (waiting for setup) |
| 24 | 30 Nov | `e205fe7` | the 26 code gaps of the 28 Nov BRD test report fixed (reminder timing, dated fallback reviewers, tax input approval and adjustments, Form 16 Part B, increment cycle group rules, arrears for corrections, expense history and receipt freeze, attendance for a date, late punches, biometric preview, payroll JV and statutory screens; I-90, I-93–I-98; migrations 0320–0345). Password recovery (FR-001) and Brevo email had been switched on live on 29 Nov |
| 25 | 1 Dec | `5bf77c0` | follow-ups to release 24: work phone extension in the profile change request (I-100, migration 0350), payroll hold escalations and expense decision due dates on the location calendar (I-99, I-101), two more pre-go-live check rules (0336, 0345) |
| 26 | 2 Dec | `269e8e0` + working tree (tree `b0aad6bacf15`) | the enhancement tracker's fixes (I-102), the worker health check `/health/worker` (I-103, migration 0355, nginx snippet), Switch role instead of "Resource not found" on own-record pages, two date-dependent tests fixed |

Each release was checked before and after installing: tests, then on the server the services, `/ready`, the public pages, error log
lines, and the live web files compared with the build file by file.

---

## 5. How to deploy a release

Only when the owner says it in plain words, for example **"deploy release 24"** (see rule 8.2). The owner commits first.

Run from Git Bash in `D:\HRMS`, with `PL`, `K`, `H` set as in section 3. Pick the next number for `N`.

```bash
# 1. Build the package on this computer (the 1 GB server can't build the web app itself)
bash deploy/scripts/package-release.sh --with-web-build "$TMP/hrms-release-N.tgz"

# 2. Copy it up and check it arrived intact (both hashes must match)
"/c/Program Files/PuTTY/pscp.exe" -batch -i "$K" -hostkey "$H" "$TMP/hrms-release-N.tgz" ubuntu@92.4.83.167:/tmp/
sha256sum "$TMP/hrms-release-N.tgz"
"$PL" -batch -i "$K" -hostkey "$H" ubuntu@92.4.83.167 "sha256sum /tmp/hrms-release-N.tgz"

# 3. Install it as a background job on the server (survives a dropped connection)
"$PL" -batch -i "$K" -hostkey "$H" ubuntu@92.4.83.167 \
  "sudo systemd-run --unit=hrms-install-rN --collect bash /var/www/html/HRMS/deploy/scripts/install-release.sh /tmp/hrms-release-N.tgz"

# 4. Wait for it (poll script below), then check
"$PL" -batch -i "$K" -hostkey "$H" ubuntu@92.4.83.167 'cat /var/www/html/HRMS/RELEASE; cat /var/www/html/HRMS/.previous/RELEASE;
  systemctl is-active hrms-api hrms-worker nginx hrms-keycloak; curl -s -o /dev/null -w "ready %{http_code}\n" http://127.0.0.1:3000/ready'
curl -s -o /dev/null -w "%{http_code}\n" https://hrstop.duckdns.org/
curl -s -o /dev/null -w "%{http_code}\n" https://hrstop.duckdns.org/kc/realms/hrms/.well-known/openid-configuration
```

During the install, "Failed to connect to 127.0.0.1 port 3000" lines in its log are normal: that's the script waiting for the API.

After installing:

- **If `deploy/` files changed** (systemd units, nginx, Keycloak settings), run `setup-server.sh` again. See `deploy/README.md`
  "Updating".
- **If the release adds permissions to a role's defaults**, run the duty refresh: the dry run first, then apply. See
  `deploy/README.md` "Updating".
- **If the Keycloak theme changed**, rebuild the image and restart Keycloak:

  ```bash
  docker build -q --build-arg KEYCLOAK_IMAGE=quay.io/keycloak/keycloak:26.8.2 -t hrms/keycloak:26.8.2 /var/www/html/HRMS/deploy/keycloak
  systemctl restart hrms-keycloak
  ```

**Rollback** to the release before, only if the last one added no migration: see `deploy/README.md` "Updating".

### Helper scripts

Earlier sessions kept these in a temporary folder that won't exist on a new computer. Save them anywhere outside the repo.

`poll-install.sh N` waits for the install job, then prints its last log lines:

```bash
#!/usr/bin/env bash
PL="/c/Program Files/PuTTY/plink.exe"; K="D:\\Oracle server\\ssh-key-2026-11-03.key"
H="SHA256:iBOHtAN/noGmtnuD8ZsuBbPuY96CMcCP5LAwnsEy5MM"; U="hrms-install-r$1"
for i in $(seq 1 80); do
  s="$("$PL" -batch -i "$K" -hostkey "$H" ubuntu@92.4.83.167 "systemctl is-active $U 2>/dev/null" 2>/dev/null | tr -d '\r')"
  case "$s" in active|activating|reloading) sleep 30 ;; *) break ;; esac
done
echo "unit state: ${s:-gone}"
"$PL" -batch -i "$K" -hostkey "$H" ubuntu@92.4.83.167 "sudo journalctl -u $U --no-pager -n 25 -o cat"
```

`live-match.mjs` checks that the live site serves exactly the files you built. Extract `apps/web/dist` from the release package,
then run `node live-match.mjs <that dist folder> https://hrstop.duckdns.org`. Every line should say `same`.

```js
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
const [dist, origin] = process.argv.slice(2);
const files = [];
const walk = (d) => readdirSync(d).forEach((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : files.push(join(d, n))));
walk(dist);
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
let same = 0, differ = 0;
for (const f of files) {
  const path = relative(dist, f).replaceAll('\\', '/');
  const res = await fetch(`${origin}/${path}`);
  const ok = res.status === 200 && sha(Buffer.from(await res.arrayBuffer())) === sha(readFileSync(f));
  ok ? same++ : differ++;
  console.log(`${ok ? 'same  ' : 'DIFFER'} ${res.status} ${path}`);
}
console.log(`${same} same, ${differ} different, of ${files.length}`);
```

---

## 6. Next step waiting on the owner: off-server backups

The code is live (release 26). The nightly backup sends an encrypted copy off the server once the setup file exists. Until then,
backups stay only on the server's own disk.

**Owner, in the Oracle Cloud console:**

1. Create a private bucket `hrms-backups` in the same region (ap-mumbai-1).
2. Add a lifecycle rule that deletes objects older than 90 days.
3. Create a pre-authenticated request on the bucket: target "Bucket", "Permit object reads and writes", no listing, far expiry date.
4. Save its URL in `D:\Oracle server\hrms-backup-upload-url.txt`. **Never paste the URL in chat**: it works like a password.
5. Tell Claude **"set up the backups"**.

**Claude then does this on the server:**

1. Installs `age` and makes the key pair.
2. Copies the private key to `D:\Oracle server\` and deletes it from the server.
3. Writes `/etc/hrms/offsite-backup.env` (mode 0600). The URL is copied from the file without being shown.
4. Runs one backup and checks that the log ends with "offsite copy … stored".
5. Tests a restore into a scratch database, then drops it.
6. Reminds the owner to keep a second copy of the private key.

Full steps are in `deploy/README.md` "Backups".

---

## 7. Before go-live (all need the owner)

| Item | Status |
|---|---|
| Off-server backups | code ready; waiting for the bucket and link file (section 6) |
| Bigger server | 1 GB is slow (Keycloak about 7 minutes to start, scanner swapped out). README asks for 4 GB or more |
| Email (SMTP) | **On since 29 Nov 2026, test addresses only** (Brevo `smtp-relay.brevo.com:587`, login and key in `D:\Oracle server\brevo-smtp-key.txt`, key on the server in `/etc/hrms/smtp-password`; server IP 92.4.83.167 approved in Brevo). Brevo accepts every message but none has arrived yet. The sender is verified in Brevo (owner, 30 Nov), so the next check is Brevo's Transactional logs (delivered, bounced or blocked) and the recipient's spam folder; a sender on the owner's own authenticated domain is the lasting fix if Gmail refuses a gmail.com sender sent through Brevo. Once a test arrives, remove `EMAIL_TEST_RECIPIENTS` to open email to everyone, and publish email rules (two administrators). Replace the SMTP key that was pasted in chat |
| Password recovery (FR-001) | **On since 29 Nov 2026**: "Forgot Password?" emails a link through the same Brevo account; the reset asks for the authenticator code before a new password. `deploy/scripts/verify-password-reset.mjs` passed on live (15 checks). Reset emails arrive once Brevo delivers |
| Statutory packs (tax, PF, ESIC, PT, Form 16) | drafts built and **switched off**; a CA must check each against the law, then a second person activates it |
| Test accounts and dummy data | owner chose to clear them **just before go-live**, with a backup first. The records can't be deleted (audit), only deactivated |
| Own domain | currently a free duckdns.org name |
| Downtime alerts | none yet; an outside monitor on `https://hrstop.duckdns.org/health` and `https://hrstop.duckdns.org/health/worker` (live since release 26: worker stopped or malware scans late; deploy/README.md "Operations") |
| User acceptance testing and a security review | not done |
| Outside inputs | bank file format (FR-102), tax rule pack and Form 16 template, PT slabs and TDS challan, biometric export format: `docs/10_owner_decisions.md` section D |

---

## 8. Working rules (owner's standing instructions)

### 8.1 Requirements and decisions

1. The BRD v8.2 above is the only requirements source.
2. On 6 Nov 2026 the owner delegated open decisions, with safeguards. Amounts, rates and limits are dated settings HR can change,
   never hard-coded. Statutory packs stay **inactive** until an authorised person activates them. Decisions made this way are
   recorded as "decided under owner delegation" and are never presented as owner-approved.
3. Synthetic data only. Never real employee data.
4. The owner wants code a person can read: long class lists go in a named constant with a comment, no selector tricks in class names,
   comments explain *why*, clear names, files of 800 lines or fewer.
5. UI: full shadcn/ui with the red HRMS brand kept. Native form fields (tests depend on them). Stay on React 18. When the owner asks
   for a UI change, make it visible, not only structural.

### 8.2 Git and the live server

1. **Claude never commits or pushes.** The owner does.
2. **Deploys and live-server changes need the owner's explicit words**, such as "deploy release 24". "Please continue" or "ok" alone is not
   approval. Answers to Claude's multiple-choice questions count.
3. No secrets in commands, logs or chat. Never pass a password as a command argument (one leaked through sudo's log once and had to
   be rotated). Never show private key contents; refer to the file path only.
4. Don't sign in to the live demo or test accounts.
5. Change code in the repository and release it. Never edit files on the server.

### 8.3 Editing on Windows

1. Use Claude's Edit and Write tools for code. Don't edit TypeScript or SQL through `sed`, `node -e` or PowerShell: backticks, `$` and
   non-ASCII characters (—, ←, ·) get mangled.
2. Never "fix" line endings of a migration. Git Bash `grep $'\r'` gives false alarms; count with `tr -cd '\r' < file | wc -c`.
3. Don't start servers on ports 3000 or 5173 on the owner's computer, and never touch its `.dev-pg` folder (the local database).
4. After stopping a background command, check for leftover `node.exe` processes by command line.

### 8.4 Running work

1. Run 2–3 builder agents at a time, 4 at most. Run full test suites one at a time: with low free memory several suites at once stall
   the machine.
2. After any cut-off, run the full API and web suites before new work. A cut-off can leave code that type-checks but fails.
3. Give the owner short, plain status updates.

### 8.5 Sign-in and permissions

1. Keycloak 26.8 refuses service-account tokens on its admin API. The User accounts screen uses the master-realm login
   `hrms-user-admin`, set by `deploy/keycloak/configure-user-admin.sh`. Don't retry the service-account design.
2. A release that adds default duties needs the duty refresh afterwards (section 5) until a third administrator exists.

---

## 9. Keeping this file current

After each release or decision, update sections 1, 4, 6 and 7 and the date at the top.
