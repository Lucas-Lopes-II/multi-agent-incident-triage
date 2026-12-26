import { randomUUID } from 'node:crypto';
import { pino, type DestinationStream, type Level } from 'pino';

// A closed list, so an event name can't drift: tests and dashboards filter on these.
export type EventName =
  | 'run.started'
  | 'log.redacted'
  | 'context.selected'
  | 'model.call.finished'
  | 'model.call.retrying'
  | 'tool.call.finished'
  | 'run.finished';

/** Sizes, counts and ids only: never secrets, log text, prompts or model answers. */
export type LogFields = Record<string, unknown>;

/** What the code that writes events needs. A run's logger and a call's logger both fit it. */
export type RunLogger = {
  readonly runId: string;
  debug(event: EventName, fields?: LogFields): void;
  info(event: EventName, fields?: LogFields): void;
  warn(event: EventName, fields?: LogFields): void;
  error(event: EventName, fields?: LogFields): void;
};

/** The logger of one tool call: its events carry the run id and the call id. */
export type CallLogger = RunLogger & {
  readonly callId: string;
  /**
   * Writes the record of the call whatever the logger's level says, so `warn` can't hide a good
   * call (GR-007). The record keeps its own level, so it looks the same at every level.
   */
  record(level: 'info' | 'warn', event: EventName, fields?: LogFields): void;
};

/** What `createLogger` returns: the logger of a run, which can also make one for each call. */
export type ServerLogger = RunLogger & {
  /**
   * A server runs many calls in one process, so each call gets its own id, and all its events
   * carry it next to the run id.
   */
  forCall(): CallLogger;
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
}: LoggerOptions = {}): ServerLogger {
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

  const writersOf = (target: pino.Logger) => ({
    debug: (event: EventName, fields: LogFields = {}) => {
      target.debug(fields, event);
    },
    info: (event: EventName, fields: LogFields = {}) => {
      target.info(fields, event);
    },
    warn: (event: EventName, fields: LogFields = {}) => {
      target.warn(fields, event);
    },
    error: (event: EventName, fields: LogFields = {}) => {
      target.error(fields, event);
    },
  });

  return {
    runId,
    ...writersOf(logger),
    forCall() {
      const callId = randomUUID();
      // `info` is the lowest level that a record uses.
      const records = logger.child({ callId }, { level: 'info' });
      return {
        runId,
        callId,
        ...writersOf(logger.child({ callId })),
        record: (recordLevel, event, fields = {}) => {
          records[recordLevel](fields, event);
        },
      };
    },
  };
}
