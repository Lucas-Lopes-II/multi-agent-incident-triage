import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createLogger, type RunLogger } from './logger.ts';

function collect() {
  const lines: string[] = [];
  return {
    destination: { write: (line: string) => lines.push(line) },
    events: () =>
      lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('createLogger', () => {
  it('writes one JSON object per event, with time, level, event name and run id', () => {
    const sink = collect();
    const logger = createLogger({ destination: sink.destination });

    logger.info('run.started', { file: 'job.log' });

    expect(sink.events()).toEqual([
      {
        time: expect.stringMatching(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        ) as unknown,
        level: 'info',
        event: 'run.started',
        runId: logger.runId,
        file: 'job.log',
      },
    ]);
  });

  it('gives every event of a run the same id, and each run its own', () => {
    const sink = collect();
    const first = createLogger({ destination: sink.destination });
    const second = createLogger({ destination: sink.destination });

    first.info('run.started');
    first.info('run.finished');
    second.info('run.started');

    expect(sink.events().map((event) => event.runId)).toEqual([
      first.runId,
      first.runId,
      second.runId,
    ]);
    expect(first.runId).not.toBe(second.runId);
  });

  it('gives every event of a call its own id next to the run id', () => {
    const sink = collect();
    const logger = createLogger({ destination: sink.destination });
    const first = logger.forCall();
    const second = logger.forCall();

    first.info('run.started', { size: 1 });
    second.info('run.started');
    first.warn('run.finished');
    logger.info('run.started');

    const events = sink.events();
    expect(events.map((event) => event.callId)).toEqual([
      first.callId,
      second.callId,
      first.callId,
      undefined,
    ]);
    expect(first.callId).not.toBe(second.callId);
    expect(events.every((event) => event.runId === logger.runId)).toBe(true);
    expect(first.runId).toBe(logger.runId);
    expect(events[0]).toMatchObject({ size: 1, level: 'info' });
  });

  it('lets the code that takes a run logger write the events of a call', () => {
    const sink = collect();
    const logger = createLogger({ destination: sink.destination });
    const call = logger.forCall();
    const pipeline = (log: RunLogger) => {
      log.info('run.started');
    };

    pipeline(call);

    expect(sink.events()).toEqual([
      expect.objectContaining({
        runId: logger.runId,
        callId: call.callId,
      }) as unknown,
    ]);
  });

  it('keeps the level of the run for a call', () => {
    const sink = collect();
    const call = createLogger({ destination: sink.destination }).forCall();

    call.debug('run.started');

    expect(sink.events()).toEqual([]);
  });

  it.each(['warn', 'error'] as const)(
    'writes the record of a call at LOG_LEVEL=%s, with its own level',
    (level) => {
      const sink = collect();
      const call = createLogger({
        level,
        destination: sink.destination,
      }).forCall();

      call.info('run.started');
      call.record('info', 'tool.call.finished', { outcome: 'ok' });
      call.record('warn', 'tool.call.finished', { outcome: 'error' });

      expect(sink.events()).toEqual([
        expect.objectContaining({ level: 'info', outcome: 'ok' }),
        expect.objectContaining({ level: 'warn', outcome: 'error' }),
      ]);
      expect(sink.events()[0]).toMatchObject({ callId: call.callId });
    },
  );

  it('leaves out the host name and process id', () => {
    const sink = collect();
    createLogger({ destination: sink.destination }).info('run.started');

    expect(sink.events()[0]).not.toHaveProperty('hostname');
    expect(sink.events()[0]).not.toHaveProperty('pid');
  });

  it('keeps debug events off unless the level asks for them', () => {
    const quiet = collect();
    createLogger({ destination: quiet.destination }).debug('context.selected');

    const verbose = collect();
    createLogger({ destination: verbose.destination, level: 'debug' }).debug(
      'context.selected',
    );

    expect(quiet.events()).toEqual([]);
    expect(verbose.events()).toHaveLength(1);
  });

  it('writes to stderr and never to stdout, which carries only the report', () => {
    const loggerPath = fileURLToPath(new URL('./logger.ts', import.meta.url));
    const script = `
      import { createLogger } from ${JSON.stringify(loggerPath)};
      const logger = createLogger();
      logger.info('run.started');
      logger.warn('model.call.finished', { attempt: 1 });
      logger.error('run.finished', { outcome: 'error' });
    `;
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script],
      {
        encoding: 'utf8',
      },
    );

    expect(child.status).toBe(0);
    expect(child.stdout).toBe('');
    expect(child.stderr.trim().split('\n')).toHaveLength(3);
  });
});
