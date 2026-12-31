import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  explainLog,
  previewRequest,
  type ExplainOptions,
} from '../../src/explain.ts';
import { createLogger } from '../../src/logging/logger.ts';
import { createAnthropicModel, MODEL } from '../../src/model/anthropic.ts';
import { ModelCallError, type ModelClient } from '../../src/model/client.ts';
import { PRICES_CHECKED_ON, callCostUsd } from '../../src/model/pricing.ts';
import { PROMPT_VERSION } from '../../src/model/request.ts';
import { expandSecrets } from '../../tests/support/secret-cases.ts';
import type { CaseResult, EvalResults } from './grade.ts';
import { Label } from './variants.ts';

// Runs the explainer on every case. It calls the real model and costs money (NFR-005), so
// without --yes it only prints the estimated cost and stops.

export type EvalCase = {
  id: string;
  log: string;
  label: Label;
  /** The planted values that must never reach the model or the report. */
  secrets: string[];
};

/** A rough upper bound for one call: a token covers about three bytes of a log, and the answer is short. */
const BYTES_PER_TOKEN = 3;
const OUTPUT_TOKENS = 2_000;

export async function loadCases(folder: string): Promise<EvalCase[]> {
  const names = (await readdir(folder)).filter((name) =>
    name.endsWith('.json'),
  );
  return Promise.all(
    names.sort().map(async (name) => {
      const id = name.replace(/\.json$/, '');
      const { log, secrets } = expandSecrets(
        await readFile(join(folder, `${id}.log`), 'utf8'),
      );
      const label = Label.parse(
        JSON.parse(await readFile(join(folder, name), 'utf8')),
      );
      return { id, log, label, secrets };
    }),
  );
}

/** The cost of one call per case. A retry would add to it. */
export async function estimateCostUsd(cases: EvalCase[]): Promise<number> {
  const logger = createLogger({ level: 'error' });
  let total = 0;
  for (const { log } of cases) {
    const { system, user } = await previewRequest(log, { logger });
    total += callCostUsd(MODEL, {
      inputTokens: Math.ceil(
        Buffer.byteLength(system + user) / BYTES_PER_TOKEN,
      ),
      outputTokens: OUTPUT_TOKENS,
    });
  }
  return total;
}

/** Counts the calls and their cost, and keeps what was sent, for the leak check. */
function metered(model: ModelClient) {
  const seen = { calls: 0, costUsd: 0, sent: '' };
  const client: ModelClient = {
    model: model.model,
    async explain(request) {
      seen.calls += 1;
      seen.sent += `${request.system}\n${request.user}\n`;
      try {
        const reply = await model.explain(request);
        seen.costUsd += reply.usage.costUsd;
        return reply;
      } catch (error) {
        // A refused or cut-off call is billed too.
        seen.costUsd +=
          error instanceof ModelCallError ? (error.usage?.costUsd ?? 0) : 0;
        throw error;
      }
    },
  };
  return { client, seen };
}

/** The name of the error and, when there is one, why the model call failed. Never the message, which can hold log text. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  const { cause } = error;
  const why =
    cause instanceof ModelCallError
      ? cause.problem
      : cause instanceof Error
        ? cause.name
        : undefined;
  return why === undefined ? error.name : `${error.name}: ${why}`;
}

/** Stops before any paid call if a run of the same day and model already left files. */
export async function assertNoPreviousRun(base: string): Promise<void> {
  for (const path of [`${base}.json`, `${base}.grades.csv`]) {
    const exists = await access(path).then(
      () => true,
      () => false,
    );
    if (exists) {
      throw new Error(
        `${path} already exists. Move or delete it first, so a run does not replace results or hand grades.`,
      );
    }
  }
}

/** The wait before a retry, which tests replace so that they never sleep. */
type EvalOptions = Pick<ExplainOptions, 'wait'>;

export async function runCase(
  { id, log, secrets }: EvalCase,
  model: ModelClient,
  { wait }: EvalOptions = {},
): Promise<CaseResult> {
  const { client, seen } = metered(model);
  const logger = createLogger({ level: 'error' });
  const startedAt = performance.now();
  let report: CaseResult['report'] = null;
  let error: string | undefined;
  try {
    report = await explainLog(log, { model: client, logger, wait });
  } catch (caught) {
    error = describeError(caught);
  }
  const latencyMs = Math.round(performance.now() - startedAt);
  const output = JSON.stringify(report);
  return {
    id,
    report,
    ...(error === undefined ? {} : { error }),
    calls: seen.calls,
    costUsd: seen.costUsd,
    latencyMs,
    leaked: secrets.some(
      (secret) => seen.sent.includes(secret) || output.includes(secret),
    ),
  };
}

export async function runEval(
  cases: EvalCase[],
  model: ModelClient,
  date: string,
  options: EvalOptions = {},
): Promise<EvalResults> {
  const results: CaseResult[] = [];
  // One at a time, so the latency of each case is its own.
  for (const evalCase of cases) {
    results.push(await runCase(evalCase, model, options));
  }
  return {
    date,
    model: model.model,
    promptVersion: PROMPT_VERSION,
    pricesCheckedOn: PRICES_CHECKED_ON,
    cases: results,
  };
}

const oneLine = (text: string) =>
  `"${text.replace(/\s+/g, ' ').replaceAll('"', '""')}"`;

/** One row per failed job: the reference and the report side by side, and a column for the grade. */
export function gradesCsv(cases: EvalCase[], results: EvalResults): string {
  const rows = results.cases.flatMap(({ id, report }) => {
    const label = cases.find((found) => found.id === id)?.label;
    if (label?.status !== 'failure found') {
      return [];
    }
    const cause =
      report?.status === 'failure found' ? report.cause : '(no failure report)';
    const steps =
      report?.status === 'failure found'
        ? report.nextSteps.map(({ action }) => action).join(' / ')
        : '';
    return [
      [
        id,
        oneLine(label.explanation ?? ''),
        oneLine(cause),
        oneLine(steps),
        '',
      ].join(','),
    ];
  });
  return (
    [
      ['id', 'reference', 'cause', 'next steps', 'grade (1-3)'].join(','),
      ...rows,
    ].join('\n') + '\n'
  );
}

async function main(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { yes: { type: 'boolean', default: false } },
  });
  const cases = await loadCases(join(import.meta.dirname, 'cases'));
  const estimate = await estimateCostUsd(cases);
  console.log(
    `${String(cases.length)} cases, one call each: about US$${estimate.toFixed(2)} (a retry can add to it).`,
  );
  if (!values.yes) {
    console.log(
      "Nothing was run. Run with --yes, with the maintainer's OK, to call the model.",
    );
    return 0;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error(
      'ANTHROPIC_API_KEY is not set. Put it in .env (see .env.example).',
    );
  }
  const model = createAnthropicModel({ apiKey });
  const date = new Date().toISOString().slice(0, 10);
  const folder = join(import.meta.dirname, 'results');
  const base = join(folder, `${date}-${model.model}`);
  await assertNoPreviousRun(base);
  const results = await runEval(cases, model, date);
  await mkdir(folder, { recursive: true });
  await writeFile(`${base}.json`, `${JSON.stringify(results, null, 2)}\n`, {
    flag: 'wx',
  });
  await writeFile(`${base}.grades.csv`, gradesCsv(cases, results), {
    flag: 'wx',
  });
  console.log(
    `Wrote ${base}.json and ${base}.grades.csv. Grade the CSV, then run "npm run eval:grade".`,
  );
  return 0;
}

if (process.argv[1] === import.meta.filename) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
