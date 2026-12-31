import { describe, expect, it, vi } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { RedactionError, redact } from './redact.ts';

// The patterns are swapped with a broken one here, instead of `redact` taking them as an
// argument: an argument would also let callers pass no patterns at all and skip redaction.
vi.mock(import('./patterns.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  SECRET_PATTERNS: [
    {
      kind: 'jwt' as const,
      get regex(): RegExp {
        throw new Error('pattern failed');
      },
    },
  ],
}));

describe('redact: failing closed', () => {
  it('GR-003: throws a RedactionError and returns nothing when redaction fails', () => {
    expect(() => redact('a log line')).toThrow(RedactionError);
  });

  it('GR-003: never puts log text in the error message', () => {
    const secret = fakeSecrets.password();
    let message = '';
    try {
      redact(`DB_PASSWORD=${secret}`);
    } catch (error) {
      message = String(error);
    }

    expect(message).toContain('Redaction failed');
    expect(message).not.toContain(secret);
  });
});
