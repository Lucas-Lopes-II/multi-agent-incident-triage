import { expect, it } from 'vitest';
import { readSettings } from './settings.ts';

it('logs at info when LOG_LEVEL is not set', () => {
  const env = {
    TRIAGE_GITHUB_TOKEN: 'token',
    TRIAGE_REPOSITORIES: 'acme/widgets',
    ANTHROPIC_API_KEY: 'key',
  };

  expect(readSettings(env).logLevel).toBe('info');
});
