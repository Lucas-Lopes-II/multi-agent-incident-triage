import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RETRY_WAIT_MS } from '../../src/explain.ts';
import { ModelCallError } from '../../src/model/client.ts';
import { FAKE_USAGE, createFakeModel } from '../../src/model/fake.ts';
import type { ModelAnswer } from '../../src/report/schema.ts';
import { parseGrades } from './grade.ts';
import {
  assertNoPreviousRun,
  estimateCostUsd,
  gradesCsv,
  loadCases,
  runEval,
  type EvalCase,
} from './run.ts';

const answer: ModelAnswer = {
  status: 'failure found',
  summary: 'The install failed.',
  confidence: 'high',
  category: 'dependency error',
  failedStep: 'Run npm ci',
  cause: 'A package is missing.',
  evidenceLines: [2],
  nextSteps: [{ action: 'Fix the name.', reason: 'Typo.' }],
};

const secret = 'planted-value-for-the-leak-check';
const evalCase = (
  id: string,
  log: string,
  secrets: string[] = [],
): EvalCase => ({
  id,
  log,
  secrets,
  label: {
    status: 'failure found',
    category: 'dependency error',
    causeLines: [2],
    explanation: 'The "package" is\nmissing.',
    tags: [],
  },
});
// The wait before a retry returns at once, so no test sleeps.
const wait = () => Promise.resolve();
const LOG =
  '##[group]Run npm ci\nnpm ERR! code E404\n##[error]Process completed with exit code 1.\n';

describe('the eval runner', () => {
  it('loads every case with its label and fills in the planted secrets', async () => {
    const cases = await loadCases(join(import.meta.dirname, 'cases'));
    expect(cases.length).toBeGreaterThanOrEqual(25);
    expect(cases.some(({ log }) => log.includes('{{secret:'))).toBe(false);
    const withSecrets = cases.filter(({ label }) =>
      label.tags.includes('secrets'),
    );
    expect(withSecrets.every(({ secrets }) => secrets.length > 0)).toBe(true);
  });

  it('estimates a cost that is more than zero and well under the budget', async () => {
    const cases = await loadCases(join(import.meta.dirname, 'cases'));
    const estimate = await estimateCostUsd(cases);
    expect(estimate).toBeGreaterThan(0);
    expect(estimate).toBeLessThan(1);
  });

  it('records the report, the calls, the cost and the latency of each case', async () => {
    const model = createFakeModel([{ answer }]);
    const results = await runEval([evalCase('a', LOG)], model, '2026-12-15');
    expect(results).toMatchObject({ date: '2026-12-15', model: 'fake' });
    expect(results.cases[0]).toMatchObject({
      id: 'a',
      calls: 1,
      costUsd: FAKE_USAGE.costUsd,
      leaked: false,
      report: { status: 'failure found' },
    });
  });

  it('counts the retry and the cost of a call that failed', async () => {
    // A cut-off answer is billed and retried; a refusal is never retried (FR-009).
    const cutOff = new ModelCallError('cut-off', 'Cut off.', {
      retryable: true,
      usage: FAKE_USAGE,
    });
    const model = createFakeModel([{ error: cutOff }, { answer }]);
    const [result] = (await runEval([evalCase('a', LOG)], model, 'd', { wait }))
      .cases;
    expect(result).toMatchObject({ calls: 2, costUsd: FAKE_USAGE.costUsd * 2 });
  });

  it('FR-009: passes its wait on to the pipeline of each case', async () => {
    const waits: number[] = [];
    const model = createFakeModel([{ answer: 'x' }, { answer }, { answer }]);
    const cases = [evalCase('a', LOG), evalCase('b', LOG)];
    await runEval(cases, model, 'd', {
      wait: (ms) => Promise.resolve(void waits.push(ms)),
    });
    expect(waits).toEqual([RETRY_WAIT_MS]);
  });

  it('records a run without a report instead of stopping', async () => {
    const bad = { answer: { nope: true } };
    const model = createFakeModel([bad, bad]);
    const [result] = (await runEval([evalCase('a', LOG)], model, 'd', { wait }))
      .cases;
    expect(result).toMatchObject({
      report: null,
      error: expect.stringMatching(/^NoReportError: \S+/) as string,
      calls: 2,
    });
  });

  it('flags a planted secret that comes back in the report', async () => {
    const model = createFakeModel([
      { answer: { ...answer, cause: `The token ${secret}` } },
    ]);
    const [result] = (await runEval([evalCase('a', LOG, [secret])], model, 'd'))
      .cases;
    expect(result?.leaked).toBe(true);
  });

  it('writes one grades row per failed job that parseGrades can read back', async () => {
    const cases = [
      evalCase('a', LOG),
      {
        ...evalCase('b', LOG),
        label: { status: 'no failure found' as const, tags: [] },
      },
    ];
    const results = await runEval(
      cases,
      createFakeModel([{ answer }, { answer }]),
      'd',
    );
    const csv = gradesCsv(cases, results);
    expect(csv.trim().split('\n')).toHaveLength(2);
    expect(csv).toContain('"The ""package"" is missing."');
    expect(parseGrades(csv.replace(/,\n/, ',2\n'))).toEqual(
      new Map([['a', 2]]),
    );
  });

  it('stops before any call when the results of the day already exist', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'eval-'));
    const base = join(folder, '2026-12-15-fake');
    await expect(assertNoPreviousRun(base)).resolves.toBeUndefined();
    await writeFile(`${base}.grades.csv`, 'id\n');
    await expect(assertNoPreviousRun(base)).rejects.toThrow(/already exists/);
  });
});
