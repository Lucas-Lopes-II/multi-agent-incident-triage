import { describe, expect, it, vi } from 'vitest';
import { fakeSecrets } from '../tests/support/fake-secrets.ts';
import {
  MAX_MODEL_CALLS,
  MAX_RETRY_AFTER_SECONDS,
  NoReportError,
  RETRY_WAIT_MS,
  explainLog,
  previewRequest,
} from './explain.ts';
import { createLogger } from './logging/logger.ts';
import {
  ModelCallError,
  type ModelCallErrorOptions,
  type ModelCallProblem,
} from './model/client.ts';
import { FAKE_USAGE, createFakeModel, type FakeReply } from './model/fake.ts';
import { Category, Confidence, type ModelAnswer } from './report/schema.ts';

const log = [
  '##[group]Run npm ci',
  'npm ERR! code E404',
  '##[error]Process completed with exit code 1.',
].join('\n');

const validAnswer: ModelAnswer = {
  status: 'failure found',
  summary: 'The install failed because a package does not exist.',
  confidence: 'high',
  category: 'dependency error',
  failedStep: 'Run npm ci',
  cause: 'The registry has no package with that name.',
  evidenceLines: [2],
  nextSteps: [
    { action: 'Fix the package name.', reason: 'It looks like a typo.' },
  ],
};

function failedCall(
  problem: ModelCallProblem,
  retryable = true,
  headers: Pick<ModelCallErrorOptions, 'retryAfter' | 'shouldRetry'> = {},
) {
  return new ModelCallError(problem, `The call failed: ${problem}.`, {
    retryable,
    ...headers,
  });
}

async function explainWith(script: readonly FakeReply[]) {
  const model = createFakeModel(script);
  const lines: string[] = [];
  const logger = createLogger({
    destination: { write: (line: string) => lines.push(line) },
  });
  // Every wait, in order, instead of a real sleep.
  const waits: number[] = [];
  const wait = (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  };

  const result = await explainLog(log, { model, logger, wait }).then(
    (report) => ({ report, error: undefined }),
    (error: unknown) => ({ report: undefined, error }),
  );

  return {
    ...result,
    calls: model.requests.length,
    waits,
    events: lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('explainLog', () => {
  it('FR-009: retries once after an answer that does not match the schema', async () => {
    const { report, calls } = await explainWith([
      { answer: { status: 'done' } },
      { answer: validAnswer },
    ]);

    expect(report?.status).toBe('failure found');
    expect(calls).toBe(2);
  });

  it('FR-005, FR-009: retries once after an answer that cites a line the model did not see', async () => {
    const { report, calls } = await explainWith([
      { answer: { ...validAnswer, evidenceLines: [99] } },
      { answer: validAnswer },
    ]);

    expect(report?.status).toBe('failure found');
    expect(calls).toBe(2);
  });

  it.each(['timeout', 'cut-off', 'api-error'] as const)(
    'FR-009: retries once after a failed call (%s), after a short wait',
    async (problem) => {
      const { report, calls, waits } = await explainWith([
        { error: failedCall(problem) },
        { answer: validAnswer },
      ]);

      expect(report?.status).toBe('failure found');
      expect(calls).toBe(2);
      expect(waits).toEqual([RETRY_WAIT_MS]);
    },
  );

  it('FR-009: waits 0.5 seconds before a retry, also after an invalid answer', async () => {
    const { waits } = await explainWith([
      { answer: 'not a report' },
      { answer: validAnswer },
    ]);

    expect(RETRY_WAIT_MS).toBe(500);
    expect(waits).toEqual([500]);
  });

  it('FR-009: without a wait given, as the CLI runs, sleeps 0.5 seconds before the retry', async () => {
    vi.useFakeTimers();
    try {
      const model = createFakeModel([{ answer: 'x' }, { answer: validAnswer }]);
      const retrying = Promise.withResolvers<undefined>();
      const write = (line: string) => {
        if (line.includes('model.call.retrying')) retrying.resolve(undefined);
      };
      const logger = createLogger({ destination: { write } });

      const report = explainLog(log, { model, logger });
      await retrying.promise;
      await vi.advanceTimersByTimeAsync(RETRY_WAIT_MS - 1);
      expect(model.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(report).resolves.toMatchObject({ status: 'failure found' });
      expect(model.requests).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    'FR-009: never sends a refused request again (retryable: %s), with a clear error',
    async (retryable) => {
      const refused = new ModelCallError(
        'refusal',
        'The model declined to answer (category: cyber).',
        { retryable },
      );

      const { report, error, calls, waits } = await explainWith([
        { error: refused },
        { answer: validAnswer },
      ]);

      expect(calls).toBe(1);
      expect(waits).toEqual([]);
      expect(report).toBeUndefined();
      expect(error).toBeInstanceOf(NoReportError);
      expect((error as Error).message).toMatch(/no report was made/);
      expect((error as Error).message).toMatch(/not sent again/);
      expect((error as Error).message).toMatch(/category: cyber/);
    },
  );

  it.each([
    ['1', 1_000],
    ['10', 10_000],
    [' 3 ', 3_000],
    ['2.5', 2_500],
  ])(
    'FR-009: waits as long as a retry-after of %j seconds asks',
    async (retryAfter, waitMs) => {
      const { report, waits } = await explainWith([
        { error: failedCall('api-error', true, { retryAfter }) },
        { answer: validAnswer },
      ]);

      expect(waits).toEqual([waitMs]);
      expect(report?.status).toBe('failure found');
    },
  );

  it.each(['', 'soon', '0', '-5', 'Wed, 23 Dec 2026 10:00:00 GMT', '0x5'])(
    'FR-009: waits 0.5 seconds when the retry-after %j cannot be read',
    async (retryAfter) => {
      const { report, waits } = await explainWith([
        { error: failedCall('api-error', true, { retryAfter }) },
        { answer: validAnswer },
      ]);

      expect(waits).toEqual([RETRY_WAIT_MS]);
      expect(report?.status).toBe('failure found');
    },
  );

  it('NFR-001: stops when retry-after asks for more than 10 seconds, saying when to try again', async () => {
    const { report, error, calls, waits } = await explainWith([
      { error: failedCall('api-error', true, { retryAfter: '11' }) },
      { answer: validAnswer },
    ]);

    expect(MAX_RETRY_AFTER_SECONDS).toBe(10);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(report).toBeUndefined();
    expect(error).toBeInstanceOf(NoReportError);
    expect((error as Error).message).toMatch(/try again in 11 seconds/i);
  });

  it('FR-009: does not retry when the API says x-should-retry: false', async () => {
    const { error, calls, waits } = await explainWith([
      { error: failedCall('api-error', true, { shouldRetry: 'false' }) },
      { answer: validAnswer },
    ]);

    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(error).toBeInstanceOf(NoReportError);
    expect((error as Error).message).toMatch(/not to send this request again/);
  });

  it('FR-009: x-should-retry: true never retries a final error', async () => {
    const rejected = failedCall('api-error', false, { shouldRetry: 'true' });

    const { error, calls, waits } = await explainWith([
      { error: rejected },
      { answer: validAnswer },
    ]);

    expect(error).toBe(rejected);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it('FR-009, NFR-003: stops after two failed tries, with a clear error and no report', async () => {
    const { report, error, calls, events, waits } = await explainWith([
      { answer: 'not a report' },
      { error: failedCall('timeout') },
      { answer: validAnswer },
    ]);

    expect(waits).toEqual([RETRY_WAIT_MS]);
    expect(report).toBeUndefined();
    expect(error).toBeInstanceOf(NoReportError);
    expect((error as Error).message).toMatch(/no valid answer in 2 tries/);
    expect(calls).toBe(MAX_MODEL_CALLS);
    expect(events.at(-1)).toMatchObject({
      level: 'error',
      event: 'run.finished',
      outcome: 'no report',
      modelCalls: 2,
    });
  });

  it('FR-009: does not retry a failure that another try cannot fix', async () => {
    const rejected = failedCall('api-error', false);

    const { error, calls, waits } = await explainWith([
      { error: rejected },
      { answer: validAnswer },
    ]);

    expect(error).toBe(rejected);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it('logs each step and every model call, with the retry as a warning', async () => {
    const { events } = await explainWith([
      { error: failedCall('timeout') },
      { answer: validAnswer },
    ]);

    expect(events.map((event) => event.event)).toEqual([
      'run.started',
      'log.redacted',
      'context.selected',
      'model.call.finished',
      'model.call.retrying',
      'model.call.finished',
      'run.finished',
    ]);
    expect(events[4]).toMatchObject({
      level: 'warn',
      attempt: 2,
      waitMs: RETRY_WAIT_MS,
    });
    const modelCalls = events.filter(
      (event) => event.event === 'model.call.finished',
    );
    expect(modelCalls[0]).toMatchObject({
      level: 'warn',
      model: 'fake',
      attempt: 1,
      outcome: 'timeout',
    });
    expect(modelCalls[1]).toMatchObject({
      level: 'info',
      model: 'fake',
      attempt: 2,
      outcome: 'valid-answer',
      ...FAKE_USAGE,
      durationMs: expect.any(Number) as unknown,
    });
    expect(events.at(-1)).toMatchObject({
      level: 'info',
      outcome: 'failure found',
      modelCalls: 2,
    });
  });

  it('GR-001, GR-002: a value hidden on one line is in no request and no report', async () => {
    const secret = fakeSecrets.password();
    const item = fakeSecrets.password();
    const secretLog = [
      `+ export REGISTRY_PASSWORD=${secret}`,
      `+ curl -fsS -u deploy:${secret} https://registry.example.com/v2/`,
      'curl: (22) The requested URL returned error: 401',
      `tokens: ["[\\"${item}\\"]"]`,
      `got ${item}`,
    ].join('\n');
    const model = createFakeModel([
      { answer: { ...validAnswer, evidenceLines: [3, 2] } },
    ]);
    const logger = createLogger({ destination: { write: () => undefined } });

    const report = await explainLog(secretLog, { model, logger });

    expect(JSON.stringify(report)).toContain('curl -fsS -u deploy:[REDACTED:');
    expect(JSON.stringify([report, model.requests])).not.toContain(secret);
    expect(JSON.stringify([report, model.requests])).not.toContain(item);
  });
});

describe('explainLog: the cost of a run', () => {
  const costing = (costUsd: number) => ({
    inputTokens: 1_000,
    outputTokens: 100,
    costUsd,
  });

  it('NFR-002: adds up the cost of every try', async () => {
    const cutOff = new ModelCallError('cut-off', 'The answer was cut off.', {
      retryable: true,
      usage: costing(0.01),
    });

    const { events } = await explainWith([
      { error: cutOff },
      { answer: validAnswer, usage: costing(0.02) },
    ]);

    expect(events.at(-1)).toMatchObject({ event: 'run.finished' });
    expect(events.at(-1)?.costUsd).toBeCloseTo(0.03, 6);
  });

  it('NFR-002: counts the cost of a refused try, which is never sent again', async () => {
    const refused = new ModelCallError('refusal', 'The model declined.', {
      retryable: false,
      usage: costing(0.01),
    });

    const { events, calls } = await explainWith([
      { error: refused },
      { answer: validAnswer, usage: costing(0.02) },
    ]);

    expect(calls).toBe(1);
    expect(events.at(-1)).toMatchObject({ event: 'run.finished' });
    expect(events.at(-1)?.costUsd).toBeCloseTo(0.01, 6);
  });

  it('NFR-002: stops instead of retrying when the retry could pass the limit', async () => {
    const { report, error, calls, waits } = await explainWith([
      { answer: 'not a report', usage: costing(0.06) },
      { answer: validAnswer },
    ]);

    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(report).toBeUndefined();
    expect(error).toBeInstanceOf(NoReportError);
    expect((error as Error).message).toMatch(/US\$0\.10/);
  });

  it('NFR-002: retries when both tries fit in the limit', async () => {
    const { report, calls } = await explainWith([
      { answer: 'not a report', usage: costing(0.05) },
      { answer: validAnswer },
    ]);

    expect(calls).toBe(2);
    expect(report?.status).toBe('failure found');
  });
});

describe('explainLog, letter case of the fixed values', () => {
  const undetermined = {
    status: 'could not determine',
    summary: 'The Log Is Too Short.',
    confidence: 'low',
  };
  const noFailure = {
    status: 'no failure found',
    summary: 'Every Step Passed.',
    confidence: 'medium',
  };

  it.each([
    ['failure found', validAnswer],
    ['no failure found', noFailure],
    ['could not determine', undetermined],
  ])(
    'FR-009: accepts "%s" with other capitals in one call',
    async (status, answer) => {
      for (const written of [
        status.toUpperCase(),
        status.replace(/^./, (c) => c.toUpperCase()),
      ]) {
        const { report, calls } = await explainWith([
          { answer: { ...answer, status: written } },
        ]);

        expect(calls).toBe(1);
        expect(report?.status).toBe(status);
      }
    },
  );

  it.each(Category.options)(
    'FR-009: accepts the category "%s" with capitals',
    async (category) => {
      const { report, calls } = await explainWith([
        { answer: { ...validAnswer, category: category.toUpperCase() } },
      ]);

      expect(calls).toBe(1);
      expect(report).toMatchObject({ category });
    },
  );

  it.each(Confidence.options)(
    'FR-009: accepts the confidence "%s" with capitals',
    async (confidence) => {
      const { report, calls } = await explainWith([
        { answer: { ...noFailure, confidence: confidence.toUpperCase() } },
      ]);

      expect(calls).toBe(1);
      expect(report).toMatchObject({ confidence });
    },
  );

  it('FR-009: keeps the capitals of the texts', async () => {
    const answer = {
      ...validAnswer,
      confidence: 'High',
      summary: 'NPM Could Not Find "Left-Pad".',
      failedStep: 'Run NPM CI',
      cause: 'The Registry Has No Such Package.',
      nextSteps: [{ action: 'Fix The Name.', reason: 'It Is A Typo.' }],
    };

    const { report } = await explainWith([{ answer }]);

    expect(report).toMatchObject({
      summary: answer.summary,
      failedStep: answer.failedStep,
      cause: answer.cause,
      nextSteps: answer.nextSteps,
    });
  });

  it.each([
    ['a wrong value', { confidence: 'Very High' }],
    ['a value with spaces', { confidence: ' High ' }],
    ['a misspelled value', { category: 'Test failures' }],
    ['an unknown key', { Extra: 'x' }],
  ])(
    'FR-009: still refuses %s and uses the second try',
    async (_name, change) => {
      const { report, calls } = await explainWith([
        { answer: { ...validAnswer, ...change } },
        { answer: validAnswer },
      ]);

      expect(calls).toBe(2);
      expect(report?.status).toBe('failure found');
    },
  );
});

describe('previewRequest', () => {
  it('FR-012: shows exactly the request that a run sends, without calling the model', async () => {
    const logger = createLogger({ destination: { write: () => undefined } });
    const model = createFakeModel([{ answer: validAnswer }]);

    const preview = await previewRequest(log, { logger });
    await explainLog(log, { model, logger });

    expect(model.requests).toEqual([preview]);
  });
});
