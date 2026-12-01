// The startup check of numeric settings (improvement plan C5): unset or whole numbers pass; anything else is refused, every bad
// setting named at once.
import { describe, expect, it } from 'vitest';
import { assertNumericSettings, numericSettingProblems, sessionSecretProblem } from './config.js';

describe('numeric settings', () => {
  it('accepts unset, blank and whole-number values', () => {
    expect(numericSettingProblems({})).toEqual([]);
    expect(numericSettingProblems({ PORT: '3000', DB_POOL_MAX: ' 12 ', SLOW_QUERY_MS: '0', SMTP_PORT: '' })).toEqual([]);
  });

  it('refuses the rest, naming each one', () => {
    expect(numericSettingProblems({ DB_POOL_MAX: 'abc', PORT: '30O0', SCAN_TIMEOUT_MS: '-5', OUTBOX_RELAY_BATCH: '1.5' })).toEqual([
      'PORT must be a whole number of 0 or more, but is "30O0"',
      'DB_POOL_MAX must be a whole number of 0 or more, but is "abc"',
      'OUTBOX_RELAY_BATCH must be a whole number of 0 or more, but is "1.5"',
      'SCAN_TIMEOUT_MS must be a whole number of 0 or more, but is "-5"',
    ]);
    expect(() => assertNumericSettings({ DB_POOL_MAX: 'abc' })).toThrow(/Invalid settings:\n {2}- DB_POOL_MAX must be a whole number/);
    expect(() => assertNumericSettings({ DB_POOL_MAX: '20' })).not.toThrow();
  });
});

describe('the production session secret (VF-02, I-102)', () => {
  // Plainly not a secret (a secret scanner must not mistake it for one); only its length matters here.
  const LONG_ENOUGH = 'a'.repeat(48);
  it('accepts a long secret of its own', () => {
    expect(sessionSecretProblem(LONG_ENOUGH, {})).toBeNull();
    expect(sessionSecretProblem(LONG_ENOUGH, { DEV_TOKEN_SECRET: 'b'.repeat(40) })).toBeNull();
  });

  it('refuses a short one, an example value of .env.example and the development secret', () => {
    expect(sessionSecretProblem('short', {})).toBe('SESSION_TOKEN_SECRET must be at least 32 characters');
    expect(sessionSecretProblem('replace-with-a-local-random-string-of-32-plus-chars', {})).toMatch(/still the example value of \.env\.example/);
    expect(sessionSecretProblem('Replace-With-Something-Long-Enough-To-Pass-32', {})).toMatch(/example value/);
    expect(sessionSecretProblem(LONG_ENOUGH, { DEV_TOKEN_SECRET: ` ${LONG_ENOUGH} ` })).toBe('SESSION_TOKEN_SECRET must not be the development secret (DEV_TOKEN_SECRET)');
  });
});
