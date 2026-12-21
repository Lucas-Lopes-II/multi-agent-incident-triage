import { describe, expect, it } from 'vitest';
import { readSettings } from './settings.ts';

const env = {
  TRIAGE_GITHUB_TOKEN: 'token',
  TRIAGE_REPOSITORIES: 'acme/widgets, acme/other',
  ANTHROPIC_API_KEY: 'key',
};

describe('readSettings', () => {
  it('reads the settings, with info as the default level', () => {
    expect(readSettings(env)).toEqual({
      githubToken: 'token',
      repositories: ['acme/widgets', 'acme/other'],
      anthropicApiKey: 'key',
      logLevel: 'info',
    });
  });

  it.each(['debug', 'info', 'warn', 'error'])(
    'accepts LOG_LEVEL %s',
    (level) => {
      expect(readSettings({ ...env, LOG_LEVEL: level }).logLevel).toBe(level);
    },
  );

  it('refuses a level in capitals', () => {
    expect(() => readSettings({ ...env, LOG_LEVEL: 'INFO' })).toThrow(
      /LOG_LEVEL/,
    );
  });

  it('never repeats a secret that is wrong', () => {
    expect(() =>
      readSettings({ ...env, TRIAGE_GITHUB_TOKEN: 'secret value' }),
    ).toThrow(/^(?!.*secret)/);
  });
});
