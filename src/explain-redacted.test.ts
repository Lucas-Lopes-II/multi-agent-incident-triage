import { describe, expect, it } from 'vitest';
import { NoReportError, explainLog, explainRedactedLog } from './explain.ts';
import { createLogger } from './logging/logger.ts';
import { ModelCallError } from './model/client.ts';
import { FAKE_USAGE, createFakeModel, type FakeReply } from './model/fake.ts';
import { redactLog } from './redaction/redact.ts';
import type { ModelAnswer } from './report/schema.ts';
import { fakeSecrets } from '../tests/support/fake-secrets.ts';

const secret = fakeSecrets.githubToken();
const rawLog = [
  '##[group]Run npm ci',
  `token: ${secret}`,
  'npm ERR! code E404',
  '##[error]Process completed with exit code 1.',
].join('\n');

const answer: ModelAnswer = {
  status: 'failure found',
  summary: 'The install failed because a package does not exist.',
  confidence: 'high',
  category: 'dependency error',
  failedStep: 'Run npm ci',
  cause: 'The registry has no package with that name.',
  evidenceLines: [3],
  nextSteps: [{ action: 'Fix the package name.', reason: 'Likely a typo.' }],
};

function options(script: readonly FakeReply[]) {
  const model = createFakeModel(script);
  const logger = createLogger({ destination: { write: () => undefined } });
  return { model, logger, wait: () => Promise.resolve() };
}

// The type tests below do on purpose what the lint rules warn about: they build a value that
// must not pass for a RedactedLog, and the type checker has to refuse it.
/* eslint-disable @typescript-eslint/no-misused-spread, @typescript-eslint/no-unsafe-class-instance-assignment */
describe('explainRedactedLog', () => {
  it('FR-007: gives the report of a redacted log, with the counts found when it was redacted', async () => {
    const redacted = redactLog(rawLog);
    const outcome = await explainRedactedLog(redacted, options([{ answer }]));

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.report.contextNotes.redacted).toEqual(redacted.counts);
    expect(Object.values(outcome.report.contextNotes.redacted)).toEqual([1]);
    expect(outcome.spent).toEqual({
      modelCalls: 1,
      costUsd: FAKE_USAGE.costUsd,
    });
  });

  it('FR-007: gives the same report as explainLog for the same text', async () => {
    const viaText = await explainLog(rawLog, options([{ answer }]));
    const outcome = await explainRedactedLog(
      redactLog(rawLog),
      options([{ answer }]),
    );

    expect(outcome).toMatchObject({ ok: true, report: viaText });
  });

  it('FR-007: counts a call that threw something unexpected', async () => {
    const model = {
      model: 'fake',
      explain: () => Promise.reject(new Error('boom')),
    };
    const logger = createLogger({ destination: { write: () => undefined } });
    const outcome = await explainRedactedLog(redactLog(rawLog), {
      model,
      logger,
    });

    expect(outcome).toMatchObject({
      ok: false,
      spent: { modelCalls: 1, costUsd: 0 },
    });
  });

  it('FR-007: gives the cost of a try that failed, and no report', async () => {
    const failure = new ModelCallError('refusal', 'The model refused.', {
      retryable: false,
      usage: FAKE_USAGE,
    });
    const outcome = await explainRedactedLog(
      redactLog(rawLog),
      options([{ error: failure }]),
    );

    expect(outcome).toEqual({
      ok: false,
      error: expect.any(NoReportError) as unknown,
      spent: { modelCalls: 1, costUsd: FAKE_USAGE.costUsd },
    });
    expect(!outcome.ok && (outcome.error as Error).cause).toBe(failure);
  });

  it('GR-007: keeps the cost of a paid answer when checking it throws something unexpected', async () => {
    const broken = Object.defineProperty({}, 'status', {
      enumerable: true,
      get() {
        throw new Error('a bug while the report is built');
      },
    });
    const outcome = await explainRedactedLog(
      redactLog(rawLog),
      options([{ answer: broken }]),
    );

    expect(outcome).toMatchObject({
      ok: false,
      spent: { modelCalls: 1, costUsd: FAKE_USAGE.costUsd },
    });
  });

  it('GR-001: the type checker refuses a plain text', async () => {
    // @ts-expect-error A string is not a RedactedLog: only redactLog makes one.
    const outcome = explainRedactedLog(rawLog, options([{ answer }]));
    await outcome.catch(() => undefined);
  });

  it('GR-001: the type checker refuses a copy of a redacted log with other text', async () => {
    const copy = { ...redactLog('nothing to hide'), text: rawLog };
    // @ts-expect-error A copy is not a RedactedLog, even with the same fields.
    const outcome = explainRedactedLog(copy, options([{ answer }]));
    await outcome.catch(() => undefined);
  });

  it('GR-001: the type checker refuses an object that only looks redacted', async () => {
    const original = { text: rawLog, counts: {}, lines: rawLog.split('\n') };
    // @ts-expect-error Only redactLog can make a RedactedLog, whatever the shape.
    const outcome = explainRedactedLog(original, options([{ answer }]));
    await outcome.catch(() => undefined);
  });
});

/* eslint-enable @typescript-eslint/no-misused-spread, @typescript-eslint/no-unsafe-class-instance-assignment */

describe('redactLog', () => {
  it('FR-013: keeps the redacted text, its counts and its lines', () => {
    const redacted = redactLog(rawLog);

    expect(redacted.text).not.toContain(secret);
    expect(redacted.lines).toHaveLength(4);
    expect(redacted.lines.join('\n')).toBe(redacted.text);
    expect(redacted.counts).toEqual({ 'github-token': 1 });
  });
});
