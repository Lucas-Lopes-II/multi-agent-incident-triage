import { randomUUID } from 'node:crypto';
import { pino, type DestinationStream, type Level } from 'pino';

// A closed list, so an event name can't drift: tests and dashboards filter on these.
export type EventName =
  | 'run.started'
  | 'log.redacted'
  | 'context.selected'
  | 'model.call.finished'
  | 'run.finished';

/** Sizes, counts and ids only: never secrets, log text, prompts or model answers. */
export type LogFields = Record<string, unknown>;

export type RunLogger = {
  readonly runId: string;
  debug(event: EventName, fields?: LogFields): void;
  info(event: EventName, fields?: LogFields): void;
  warn(event: EventName, fields?: LogFields): void;
  error(event: EventName, fields?: LogFields): void;
};

export type LoggerOptions = {
  level?: Level;
  /** Where the JSON lines go. Tests pass a collector; the default is stderr. */
  destination?: DestinationStream;
};

/** A logger for one run: every event it writes carries the same run id. */
export function createLogger({
  level = 'info',
  destination,
}: LoggerOptions = {}): RunLogger {
  const runId = randomUUID();
  const logger = pino(
    {
      level,
      messageKey: 'event',
      // Replaces pino's default host name and process id: noise in a log, and a host name can
      // be personal.
      base: { runId },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
    },
    // Stdout carries only the report. Writing synchronously means no line is lost when the
    // command exits right after an error.
    destination ?? pino.destination({ dest: 2, sync: true }),
  );

  const at =
    (method: Level) =>
    (event: EventName, fields: LogFields = {}) => {
      logger[method](fields, event);
    };

  return {
    runId,
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
}
