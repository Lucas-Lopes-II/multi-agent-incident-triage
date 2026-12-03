import { inspect, parseArgs } from 'node:util';
import { explainLog, previewRequest } from './explain.ts';
import { readLog } from './input/read-log.ts';
import { createLogger } from './logging/logger.ts';
import { createAnthropicModel } from './model/anthropic.ts';
import type { ModelRequest } from './model/client.ts';
import { PROMPT_VERSION } from './model/request.ts';

// The only place that touches arguments, the environment, stdout and the exit status.
// Everything else gets plain values, so it can be tested without a process.

const USAGE = 'Usage: node src/cli.ts <log file> [--preview]';

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
type LogLevel = (typeof LOG_LEVELS)[number];

type Settings = { file: string; logLevel: LogLevel } & (
  { preview: true } | { preview: false; apiKey: string }
);

/** Reads every setting once, before any work, and stops on the first one that is wrong. */
function readSettings(args: string[], env: NodeJS.ProcessEnv): Settings {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { preview: { type: 'boolean', default: false } },
      allowPositionals: true,
    });
  } catch (error) {
    throw new Error(`${messageOf(error)}\n${USAGE}`, { cause: error });
  }
  const [file, ...extra] = parsed.positionals;
  if (file === undefined || extra.length > 0) {
    throw new Error(`Give exactly one log file.\n${USAGE}`);
  }

  const logLevel = env.LOG_LEVEL ?? 'info';
  if (!isLogLevel(logLevel)) {
    throw new Error(
      `LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, not "${logLevel}".`,
    );
  }

  if (parsed.values.preview) {
    return { file, logLevel, preview: true };
  }
  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error(
      'ANTHROPIC_API_KEY is not set. Put it in .env (see .env.example), or run with ' +
        '--preview to see what would be sent, without calling the model.',
    );
  }
  // The key goes in an HTTP header. An invalid character there makes fetch fail with an error that
  // can hold the key, and that looks like a network problem.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new Error(
      'ANTHROPIC_API_KEY has a character that no key has, such as a space, a line break or "…". ' +
        'Copy the key again.',
    );
  }
  return { file, logLevel, preview: false, apiKey };
}

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/** Exactly what would be sent: the instructions, then the user message with the log. */
function formatPreview({ system, user }: ModelRequest): string {
  return `=== system prompt (${PROMPT_VERSION}) ===\n${system}\n=== user message ===\n${user}\n`;
}

/** The report or the preview goes to stdout, and the status is 0 only when it was printed (FR-010). */
async function main(): Promise<number> {
  let settings: Settings;
  try {
    settings = readSettings(process.argv.slice(2), process.env);
  } catch (error) {
    printError(error, false);
    return 1;
  }

  const logger = createLogger({ level: settings.logLevel });
  try {
    const log = await readLog(settings.file);
    if (settings.preview) {
      const request = await previewRequest(log, { logger });
      process.stdout.write(formatPreview(request));
    } else {
      const model = createAnthropicModel({ apiKey: settings.apiKey });
      const report = await explainLog(log, { model, logger });
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }
    return 0;
  } catch (error) {
    printError(error, settings.logLevel === 'debug');
    return 1;
  }
}

/** The message says what to fix. The stack trace and its causes appear at debug level only. */
function printError(error: unknown, withDetails: boolean): void {
  process.stderr.write(`Error: ${messageOf(error)}\n`);
  if (withDetails) {
    process.stderr.write(`${inspect(error)}\n`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : inspect(error);
}

// The reader can close early, as in "--preview | head". The output was cut, so the status is 1
// (FR-010), but it isn't a crash, so there is no stack trace.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') {
    throw error;
  }
  process.exit(1);
});

// Setting the exit code, not calling process.exit(), lets stdout finish writing first.
process.exitCode = await main();
