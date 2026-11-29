// End-to-end check of password recovery (FR-001) on the server, the way a browser does it, through nginx (https://127.0.0.1, trusting
// the server's own certificate), with a temporary synthetic Keycloak user who has an authenticator app:
//   1. the sign-in page offers "Forgot password?";
//   2. asking for a link for an unknown address and for the user's address gives the same answer, and only the user gets an email
//      (recovery reveals no account's existence);
//   3. the emailed link asks for the authenticator code before a new password, and a wrong code does not get past it;
//   4. with the code a new password is set, the browser comes back signed in, and the HRMS API accepts that sign-in (the second factor is
//      in the ID token; the synthetic user has no HRMS account, so the answer must be SIGN_IN_NO_ACCOUNT);
//   5. the old password no longer works, and the new one does (with the code).
// For the check only, the realm's email goes to a catcher inside this script (on 127.0.0.1: Keycloak uses host networking), and it is put
// back to the HRMS email settings (SMTP_* in /etc/hrms/hrms.env) at the end, whatever happens. The check takes about two minutes; a real
// reset asked for during them would not be emailed. The temporary user is always deleted.
//
//   sudo NODE_EXTRA_CA_CERTS=/etc/hrms/tls/hrms.crt node /var/www/html/HRMS/deploy/scripts/verify-password-reset.mjs
// (reads /etc/hrms/keycloak.env and /etc/hrms/hrms.env itself; the browser helpers are the same as verify-sign-in.mjs's).
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';

for (const file of ['/etc/hrms/keycloak.env', '/etc/hrms/hrms.env']) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const LOCAL = 'https://127.0.0.1';
const KC_DIRECT = 'http://127.0.0.1:8080/kc';
const RESET_FLOW = 'hrms-reset-credentials';
const issuer = process.env.OIDC_ISSUER;
const clientId = process.env.OIDC_CLIENT_ID ?? 'hrms-web';
if (!issuer || !process.env.KC_BOOTSTRAP_ADMIN_PASSWORD) throw new Error('OIDC_ISSUER or the Keycloak administrator is missing from /etc/hrms');
if (!process.env.SMTP_HOST) throw new Error('The HRMS email channel is off (no SMTP_HOST): password recovery is not offered, nothing to check');
const publicOrigin = new URL(issuer).origin;
const redirectUri = `${publicOrigin}/signed-in`;
const local = (url) => url.replace(publicOrigin, LOCAL);
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const decodeHtml = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (ok, what, detail = '') => {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? ` — ${detail}` : ''}`);
};

function totp(secret, step = Math.floor(Date.now() / 1000 / 30)) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', Buffer.from(secret, 'utf8')).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** A code that is wrong now and in the steps either side (Keycloak accepts one step of clock difference). */
function wrongCode(secret) {
  const now = Math.floor(Date.now() / 1000 / 30);
  const valid = new Set([now - 1, now, now + 1].map((step) => totp(secret, step)));
  return ['000000', '111111', '222222'].find((code) => !valid.has(code));
}
const nextCode = async () => {   // a code is accepted once: wait for the next 30-second step
  const wait = 30_000 - (Date.now() % 30_000) + 1500;
  console.log(`Waiting ${Math.round(wait / 1000)} s for the next one-time code…`);
  await sleep(wait);
};

function browser() {
  const jar = new Map();
  return async function go(url, init = {}) {
    const headers = { ...(init.headers ?? {}), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    const res = await fetch(local(url), { ...init, headers, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(c) || value === '') jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
}

/** The form with this id: its action and fields. */
function form(html, id) {
  const m = html?.match(new RegExp(`<form[^>]*id="${id}"[^>]*>([\\s\\S]*?)</form>`));
  if (!m) return null;
  const action = decodeHtml(m[0].match(/action="([^"]+)"/)[1]);
  const fields = {};
  for (const input of m[1].matchAll(/<input[^>]*>/g)) {
    const name = input[0].match(/name="([^"]+)"/)?.[1];
    if (!name) continue;
    const type = input[0].match(/type="([^"]+)"/)?.[1] ?? 'text';
    if (type === 'checkbox' && !/checked/.test(input[0])) continue;
    fields[name] = decodeHtml(input[0].match(/value="([^"]*)"/)?.[1] ?? '');
  }
  return { action, fields };
}
const post = (go, f, values) =>
  go(f.action, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...f.fields, ...values }).toString() });

/** Follows Keycloak's redirects until it sends the browser back to the app (the code) or shows a page. */
async function follow(go, res) {
  for (let i = 0; i < 10 && res.status >= 300 && res.status < 400; i++) {
    const location = res.headers.get('location');
    if (location.startsWith(redirectUri)) return { back: new URL(location) };
    res = await go(new URL(location, publicOrigin).toString());
  }
  return { page: await res.text(), status: res.status };
}

/** The message Keycloak shows on a page (its feedback or alert text), for comparing two answers. */
function shownMessage(html) {
  const text = html?.match(/class="[^"]*(?:kc-feedback-text|alert__title)[^"]*"[^>]*>\s*([^<]+)</)?.[1];
  return text ? decodeHtml(text).replace(/\s+/g, ' ').trim() : '';
}

/** Opens the sign-in page for the web app, as the app's sign-in button does: the page and what is needed to finish later. */
async function openSignIn(meta, go) {
  const started = { state: b64url(randomBytes(32)), nonce: b64url(randomBytes(32)), verifier: b64url(randomBytes(48)) };
  const auth = new URL(meta.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: 'openid email profile', state: started.state, nonce: started.nonce,
    code_challenge: b64url(createHash('sha256').update(started.verifier).digest()), code_challenge_method: 'S256',
  })) auth.searchParams.set(k, v);
  const step = await follow(go, await go(auth.toString()));
  return { ...started, page: step.page };
}

/** Answers pages until the browser is sent back to the app (or a page is not recognised). */
async function walk(go, step, onPage) {
  const seen = [];
  while (step.page) {
    const next = await onPage(step.page, seen);
    if (!next) return { stuckAt: step.page, seen };
    step = await follow(go, await post(go, next.form, next.values));
  }
  return { back: step.back, seen };
}

/** Exchanges the code the browser came back with, and hands the ID token to the HRMS API as the web app does. */
async function finish(meta, go, started, back) {
  if (back.searchParams.get('state') !== started.state) throw new Error('state mismatch');
  const tokenRes = await go(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: redirectUri, client_id: clientId, code_verifier: started.verifier }).toString(),
  });
  const tokens = await tokenRes.json();
  if (!tokens.id_token) throw new Error(`No ID token: ${JSON.stringify(tokens)}`);
  const claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString());
  const api = await fetch(`${LOCAL}/sign-in/oidc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: tokens.id_token, nonce: started.nonce }) });
  return { claims, api: { status: api.status, body: await api.json().catch(() => ({})) } };
}
const acceptedByHrms = (r) => r.api.status === 401 && r.api.body.error === 'SIGN_IN_NO_ACCOUNT';

// ---- A mail catcher: the smallest SMTP server Keycloak can hand a message to (no TLS, no sign-in, on 127.0.0.1 only) -------------------
function mailCatcher() {
  const messages = [];
  const server = createServer((socket) => {
    let buffer = '';
    let data = null;   // the message being received after DATA, or null between messages
    socket.write('220 hrms-reset-check ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== null) {
          if (line === '.') {
            messages.push(data);
            data = null;
            socket.write('250 OK\r\n');
          } else data += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 hrms-reset-check\r\n');
        else if (verb === 'DATA') {
          data = '';
          socket.write('354 End with .\r\n');
        } else if (verb === 'QUIT') socket.end('221 Bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, messages })));
}
const waitForMail = async (catcher, count, ms = 20_000) => {
  for (let t = 0; t < ms && catcher.messages.length < count; t += 500) await sleep(500);
  return catcher.messages.length >= count;
};
/** The reset link in a message, whether its parts are quoted-printable (soft line breaks and escapes undone) or base64. */
function resetLink(message) {
  const quotedPrintable = message.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const base64Parts = [...message.matchAll(/Content-Transfer-Encoding: base64\r\n(?:[^\r\n]+\r\n)*\r\n([A-Za-z0-9+/=\r\n]+)/gi)]
    .map((part) => Buffer.from(part[1].replace(/\s+/g, ''), 'base64').toString('utf8'));
  for (const text of [quotedPrintable, ...base64Parts]) {
    const link = text.match(/https?:\/\/[^\s"<>]*\/login-actions\/action-token\?[^\s"<>]*/)?.[0];
    if (link) return decodeHtml(link);
  }
  return null;
}
/** Whether the message's To header names this address (alone, or as "Name <address>"). */
const addressedTo = (message, address) => {
  const headers = message.split('\r\n\r\n')[0].replace(/\r\n[ \t]+/g, ' ');
  return headers.split('\r\n').some((h) => /^to:/i.test(h) && h.toLowerCase().includes(address.toLowerCase()));
};

// ---- Keycloak administration (direct, on the server) -------------------------------------------------------------------------------
// A fresh token for every call: master-realm tokens live 60 seconds and this check takes longer.
async function adminToken() {
  const res = await fetch(`${KC_DIRECT}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: process.env.KC_BOOTSTRAP_ADMIN_USERNAME, password: process.env.KC_BOOTSTRAP_ADMIN_PASSWORD }),
  });
  const token = (await res.json()).access_token;
  if (!token) throw new Error(`Keycloak administrator sign-in failed: HTTP ${res.status}`);
  return token;
}
const admin = async (path, init = {}) =>
  fetch(`${KC_DIRECT}/admin/realms/hrms${path}`, { ...init, headers: { authorization: `Bearer ${await adminToken()}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });

/** The realm's email settings as configure-realm.sh writes them from the HRMS email settings (put back at the end of the check). */
function hrmsRealmEmail() {
  const security = process.env.SMTP_SECURITY || 'starttls';
  const user = process.env.SMTP_USER ?? '';
  const smtp = {
    host: process.env.SMTP_HOST, port: process.env.SMTP_PORT || '587', from: process.env.SMTP_FROM, fromDisplayName: 'HRMS',
    ssl: String(security === 'tls'), starttls: String(security === 'starttls'), auth: String(user !== ''),
  };
  if (user) Object.assign(smtp, { user, password: readFileSync(process.env.SMTP_PASSWORD_FILE, 'utf8').replace(/[\r\n]+$/, '') });
  return smtp;
}
const setRealmEmail = async (smtpServer) => {
  const res = await admin('', { method: 'PUT', body: JSON.stringify({ smtpServer }) });
  if (res.status !== 204) throw new Error(`Could not change the realm's email settings: HTTP ${res.status}`);
};

// ---- The check ---------------------------------------------------------------------------------------------------------------------
const realm = await (await admin('')).json();
check(realm.resetPasswordAllowed === true && realm.resetCredentialsFlow === RESET_FLOW, 'the realm offers password recovery through the HRMS journey',
  `resetPasswordAllowed=${realm.resetPasswordAllowed}, flow=${realm.resetCredentialsFlow}`);
const meta = await (await fetch(`${LOCAL}/kc/realms/hrms/.well-known/openid-configuration`)).json();

const user = { email: `reset-check-${randomBytes(4).toString('hex')}@example.invalid`, password: `Check-${randomBytes(12).toString('hex')}` };
const newPassword = `Changed-${randomBytes(12).toString('hex')}`;
const created = await admin('/users', {
  method: 'POST',
  body: JSON.stringify({ username: user.email, email: user.email, emailVerified: true, enabled: true, firstName: 'Reset', lastName: 'Check', credentials: [{ type: 'password', value: user.password, temporary: false }] }),
});
if (created.status !== 201) throw new Error(`Could not create the temporary user: HTTP ${created.status} ${await created.text()}`);
const userId = created.headers.get('location').split('/').pop();
console.log(`Temporary user ${user.email} created`);

const catcher = await mailCatcher();
let realmEmailChanged = false;
try {
  // 0. The user signs in once and sets up an authenticator app, as every person does at their first sign-in.
  let secret = '';
  {
    const go = browser();
    const started = await openSignIn(meta, go);
    const login = form(started.page, 'kc-form-login');
    if (!login) throw new Error('No sign-in form');
    const done = await walk(go, await follow(go, await post(go, login, { username: user.email, password: user.password })), async (page, seen) => {
      const setup = form(page, 'kc-totp-settings-form');
      if (!setup || seen.includes('totp-setup')) return null;
      seen.push('totp-setup');
      secret = setup.fields.totpSecret;
      return { form: setup, values: { totp: totp(secret), userLabel: 'reset check' } };
    });
    if (!done.back || !secret) throw new Error('The temporary user could not set up an authenticator app');
  }

  // 1. The sign-in page offers "Forgot password?".
  const askForLink = async (email) => {
    const go = browser();
    const started = await openSignIn(meta, go);
    const href = started.page?.match(/href="([^"]*\/login-actions\/reset-credentials[^"]*)"/)?.[1];
    if (!href) return { offered: false };
    const resetPage = (await follow(go, await go(new URL(decodeHtml(href), publicOrigin).toString()))).page;
    const resetForm = form(resetPage, 'kc-reset-password-form');
    if (!resetForm) return { offered: false };
    const after = await follow(go, await post(go, resetForm, { username: email }));
    return { offered: true, go, started, status: after.status, message: shownMessage(after.page) };
  };

  // 2. The same answer for an unknown address and for the user's; only the user gets an email.
  await setRealmEmail({ host: '127.0.0.1', port: String(catcher.port), from: process.env.SMTP_FROM, fromDisplayName: 'HRMS', ssl: 'false', starttls: 'false', auth: 'false' });
  realmEmailChanged = true;
  const unknown = await askForLink(`nobody-${randomBytes(4).toString('hex')}@example.invalid`);
  check(unknown.offered, 'the sign-in page offers "Forgot password?" and its form');
  await sleep(5000);
  const mailsForUnknown = catcher.messages.length;
  const known = await askForLink(user.email);
  const mailed = await waitForMail(catcher, mailsForUnknown + 1);
  check(unknown.message !== '' && unknown.message === known.message && unknown.status === known.status,
    'an unknown address and a real one get the same answer', `"${known.message}"`);
  check(mailsForUnknown === 0 && mailed && catcher.messages.length === 1, 'only the real address is sent an email',
    `${mailsForUnknown} for the unknown address, ${catcher.messages.length - mailsForUnknown} for the user`);
  const message = catcher.messages.at(-1) ?? '';
  check(addressedTo(message, user.email), 'the email is addressed to the user');
  const link = resetLink(message);
  check(link !== null, 'the email holds a reset link');

  // 3. The link asks for the authenticator code first, and a wrong code does not get to the new password.
  const go = known.go;
  let step = await follow(go, await go(link));
  check(form(step.page, 'kc-otp-login-form') && !form(step.page, 'kc-passwd-update-form'), 'the link asks for the authenticator code before a new password');
  step = await follow(go, await post(go, form(step.page, 'kc-otp-login-form'), { otp: wrongCode(secret) }));
  check(form(step.page, 'kc-otp-login-form') && !form(step.page, 'kc-passwd-update-form'), 'a wrong code does not get to the new password');

  // 4. With the code: the new password, back in the app signed in, and the HRMS API accepts the sign-in.
  await nextCode();
  step = await follow(go, await post(go, form(step.page, 'kc-otp-login-form'), { otp: totp(secret) }));
  const passwordForm = form(step.page, 'kc-passwd-update-form');
  check(passwordForm, 'with the code, a new password is asked for');
  const reset = await walk(go, await follow(go, await post(go, passwordForm, { 'password-new': newPassword, 'password-confirm': newPassword })), async () => null);
  check(reset.back, 'after the new password the browser is back in the app, signed in', reset.back ? '' : `stopped at: ${reset.stuckAt?.match(/<title>([^<]*)/)?.[1]}`);
  if (reset.back) {
    const signedIn = await finish(meta, go, known.started, reset.back);
    check((signedIn.claims.amr ?? []).includes('otp'), 'the ID token after the reset says the second factor was used', `amr=${JSON.stringify(signedIn.claims.amr)}`);
    check(acceptedByHrms(signedIn), 'the HRMS API accepts the sign-in after the reset', `HTTP ${signedIn.api.status} ${signedIn.api.body.error}`);
  }

  // 5. The old password no longer works; the new one does, with the code.
  {
    const go2 = browser();
    const started = await openSignIn(meta, go2);
    const after = await follow(go2, await post(go2, form(started.page, 'kc-form-login'), { username: user.email, password: user.password }));
    check(form(after.page, 'kc-form-login') && !form(after.page, 'kc-otp-login-form'), 'the old password is refused');
  }
  {
    await nextCode();
    const go3 = browser();
    const started = await openSignIn(meta, go3);
    const done = await walk(go3, await follow(go3, await post(go3, form(started.page, 'kc-form-login'), { username: user.email, password: newPassword })), async (page, seen) => {
      const otp = form(page, 'kc-otp-login-form');
      if (!otp || seen.includes('otp')) return null;
      seen.push('otp');
      return { form: otp, values: { otp: totp(secret) } };
    });
    check(done.back && done.seen.includes('otp'), 'the new password signs in, with the authenticator code');
    if (done.back) check(acceptedByHrms(await finish(meta, go3, started, done.back)), 'the HRMS API accepts the sign-in with the new password');
  }
} finally {
  if (realmEmailChanged) {
    await setRealmEmail(hrmsRealmEmail()).then(
      () => console.log('Realm email put back to the HRMS email settings'),
      (e) => console.log(`COULD NOT PUT BACK the realm's email settings (${e.message}): run deploy/keycloak/configure-realm.sh`),
    );
  }
  catcher.server.close();
  const del = await admin(`/users/${userId}`, { method: 'DELETE' });
  console.log(del.status === 204 ? 'Temporary user deleted' : `COULD NOT DELETE the temporary user ${user.email}: HTTP ${del.status}`);
}
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} check(s) failed` : 'All password recovery checks passed');
process.exit(failed ? 1 : 0);
