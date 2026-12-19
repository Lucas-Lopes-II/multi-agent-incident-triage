import { describe, expect, it } from 'vitest';
import {
  MAX_MODEL_CALLS,
  NoReportError,
  explainLog,
  previewRequest,
} from './explain.ts';
import { createLogger } from './logging/logger.ts';
import { ModelCallError, type ModelCallProblem } from './model/client.ts';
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

function failedCall(problem: ModelCallProblem, retryable = true) {
  return new ModelCallError(problem, `The call failed: ${problem}.`, {
    retryable,
  });
}

async function explainWith(script: readonly FakeReply[]) {
  const model = createFakeModel(script);
  const lines: string[] = [];
  const logger = createLogger({
    destination: { write: (line: string) => lines.push(line) },
  });

  const result = await explainLog(log, { model, logger }).then(
    (report) => ({ report, error: undefined }),
    (error: unknown) => ({ report: undefined, error }),
  );

  return {
    ...result,
    calls: model.requests.length,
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

  it.each(['timeout', 'refusal', 'cut-off', 'api-error'] as const)(
    'FR-009: retries once after a failed call (%s)',
    async (problem) => {
      const { report, calls } = await explainWith([
        { error: failedCall(problem) },
        { answer: validAnswer },
      ]);

      expect(report?.status).toBe('failure found');
      expect(calls).toBe(2);
    },
  );

  it('FR-009, NFR-003: stops after two failed tries, with a clear error and no report', async () => {
    const { report, error, calls, events } = await explainWith([
      { answer: 'not a report' },
      { error: failedCall('timeout') },
      { answer: validAnswer },
    ]);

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

    const { error, calls } = await explainWith([
      { error: rejected },
      { answer: validAnswer },
    ]);

    expect(error).toBe(rejected);
    expect(calls).toBe(1);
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
      'model.call.finished',
      'run.finished',
    ]);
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
});

describe('explainLog: the cost of a run', () => {
  const costing = (costUsd: number) => ({
    inputTokens: 1_000,
    outputTokens: 100,
    costUsd,
  });

  it('NFR-002: adds up the cost of every try, refused ones included', async () => {
    const refused = new ModelCallError('refusal', 'The model declined.', {
      retryable: true,
      usage: costing(0.01),
    });

    const { events } = await explainWith([
      { error: refused },
      { answer: validAnswer, usage: costing(0.02) },
    ]);

    expect(events.at(-1)).toMatchObject({ event: 'run.finished' });
    expect(events.at(-1)?.costUsd).toBeCloseTo(0.03, 6);
  });

  it('NFR-002: stops instead of retrying when the retry could pass the limit', async () => {
    const { report, error, calls } = await explainWith([
      { answer: 'not a report', usage: costing(0.06) },
      { answer: validAnswer },
    ]);

    expect(calls).toBe(1);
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

  it.each([null, 'High', 7, ['High']])(
    'FR-009: refuses an answer that is not an object (%j) without throwing',
    async (answer) => {
      const { report, calls } = await explainWith([
        { answer },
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
