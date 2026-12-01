// Startup check of the numeric settings (improvement plan C5). Each setting is read where it is used and falls back to its default
// when unset; a value that is set but is not a whole number (DB_POOL_MAX=abc, PORT=30OO) would otherwise be ignored without a word
// or become NaN. The API, the development server and the worker refuse to start instead, naming every bad setting at once.

/** The numeric settings read from the environment (.env.example lists them with their defaults). */
export const NUMERIC_SETTINGS: readonly string[] = [
  'PORT',
  'DB_POOL_MAX',
  'DB_STATEMENT_TIMEOUT_MS',
  'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS',
  'DB_CONNECTION_TIMEOUT_MS',
  'HTTP_READ_DEADLINE_MS',
  'DB_READ_STATEMENT_TIMEOUT_MS',
  'DB_READ_LOCK_TIMEOUT_MS',
  'HTTP_WRITE_DEADLINE_MS',
  'DB_WRITE_STATEMENT_TIMEOUT_MS',
  'DB_WRITE_LOCK_TIMEOUT_MS',
  'HTTP_BATCH_DEADLINE_MS',
  'DB_BATCH_STATEMENT_TIMEOUT_MS',
  'DB_BATCH_LOCK_TIMEOUT_MS',
  'DB_BULK_STATEMENT_TIMEOUT_MS',
  'DB_BULK_LOCK_TIMEOUT_MS',
  'OUTBOX_RELAY_BATCH',
  'OUTBOX_RELAY_INTERVAL_MS',
  'SCHEDULED_RUN_LEASE_MS',
  'REMINDER_CHUNK_SIZE',
  'CELEBRATION_PAGE_SIZE',
  'CELEBRATION_RECIPIENT_BATCH',
  'SCAN_PER_TICK',
  'SCAN_MAX_ATTEMPTS',
  'SCAN_BACKOFF_BASE_MS',
  'SCAN_BACKOFF_MAX_MS',
  'SCAN_TIMEOUT_MS',
  'SCAN_PAUSE_AFTER_ERRORS',
  'SCAN_INLINE_CONCURRENCY',
  'SMTP_PORT',
  'SMTP_TIMEOUT_MS',
  'CLAMD_PORT',
  'SLOW_QUERY_MS',
  'WORKER_SILENT_AFTER_MS',
  'SCAN_WAIT_ALERT_MS',
];

/** The bad numeric settings, in words; empty when all are unset or whole numbers. */
export function numericSettingProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const problems: string[] = [];
  for (const name of NUMERIC_SETTINGS) {
    const value = env[name];
    if (value === undefined || value.trim() === '') continue;
    if (!/^\d+$/.test(value.trim())) problems.push(`${name} must be a whole number of 0 or more, but is "${value}"`);
  }
  return problems;
}

/** Throws, naming every bad numeric setting, before anything starts. */
export function assertNumericSettings(env: NodeJS.ProcessEnv = process.env): void {
  const problems = numericSettingProblems(env);
  if (problems.length > 0) throw new Error(`Invalid settings:\n  - ${problems.join('\n  - ')}`);
}

// The production session secret (VF-02 of the 1 Dec 2026 enhancement tracker, docs/03 I-102). Production signs the HRMS session
// tokens with SESSION_TOKEN_SECRET (main.ts) and the development server with DEV_TOKEN_SECRET (server.ts). Whoever knows the secret can
// make a session, so production refuses one that is short, still an example value of .env.example ("replace-with-…"), or the
// development secret of the same environment. setup-server.sh writes a random one of 64 characters.

/** The shortest session secret production accepts. */
export const MIN_SESSION_SECRET_LENGTH = 32;
/** How every example value in .env.example begins: a value that still does is not a secret. */
const EXAMPLE_VALUE_PREFIX = 'replace-with';

/** What is wrong with a production session secret, in words; null when nothing is. */
export function sessionSecretProblem(secret: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (secret.length < MIN_SESSION_SECRET_LENGTH) return `SESSION_TOKEN_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters`;
  if (secret.toLowerCase().startsWith(EXAMPLE_VALUE_PREFIX)) return 'SESSION_TOKEN_SECRET is still the example value of .env.example: set a random secret of your own';
  const development = env.DEV_TOKEN_SECRET?.trim();
  if (development && development === secret) return 'SESSION_TOKEN_SECRET must not be the development secret (DEV_TOKEN_SECRET)';
  return null;
}
