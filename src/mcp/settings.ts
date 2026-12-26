import { parseRepositories } from '../github/repositories.ts';

// FR-002: every setting is read once, at startup. The same level list as spec 001's command, in
// lower case only: `INFO` is invalid there too.
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export type ServerSettings = {
  githubToken: string;
  repositories: string[];
  anthropicApiKey: string;
  logLevel: LogLevel;
};

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsError';
  }
}

/**
 * A secret goes in an HTTP header, where a character outside visible ASCII makes `fetch` fail
 * with an error that can hold the secret. The message never repeats the value.
 */
function readSecret(
  env: NodeJS.ProcessEnv,
  name: string,
  hint: string,
): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new SettingsError(`${name} is not set. ${hint}`);
  }
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new SettingsError(
      `${name} has a character that no token or key has, such as a space, a line break or "…". Copy it again.`,
    );
  }
  return value;
}

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/** Stops at the first setting that is missing or invalid, naming it (conventions: "Configuration"). */
export function readSettings(env: NodeJS.ProcessEnv): ServerSettings {
  const githubToken = readSecret(
    env,
    'TRIAGE_GITHUB_TOKEN',
    'Create a read-only token and put it in .env (see .env.example).',
  );

  const list = env['TRIAGE_REPOSITORIES'];
  if (list === undefined) {
    throw new SettingsError(
      'TRIAGE_REPOSITORIES is not set. List the repositories the server may read, such as owner/name,owner/other.',
    );
  }
  const repositories = parseRepositories(list);

  const anthropicApiKey = readSecret(
    env,
    'ANTHROPIC_API_KEY',
    'explain_job needs it (see .env.example).',
  );

  const logLevel = env['LOG_LEVEL'] ?? 'info';
  if (!isLogLevel(logLevel)) {
    throw new SettingsError(
      `LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, in lower case, not "${logLevel}".`,
    );
  }
  return { githubToken, repositories, anthropicApiKey, logLevel };
}
