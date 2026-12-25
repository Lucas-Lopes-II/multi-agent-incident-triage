import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createLogger, type RunLogger } from '../../src/logging/logger.ts';
import { DESCRIPTIONS_VERSION } from '../../src/mcp/descriptions.ts';
import { createAnthropicModel } from '../../src/model/anthropic.ts';
import type { ModelClient } from '../../src/model/client.ts';
import { PRICES_CHECKED_ON } from '../../src/model/pricing.ts';
import { PROMPT_VERSION as EXPLAINER_PROMPT_VERSION } from '../../src/model/request.ts';
import { loadCases } from './cases.ts';
import type { Cases } from './fake-repository.ts';
import type { Check } from './grade.ts';
import {
  answerQuestion,
  evalTools,
  loadPrompt,
  PROMPT_VERSION,
  type QuestionRun,
  type ToolUseModel,
} from './loop.ts';
import { createSpendingMeter, SPENDING_LIMIT_USD } from './meter.ts';
import { createToolUseModel } from './model.ts';
import { runResults, type QuestionResult } from './results.ts';

// Asks every question of the tool-use eval and writes what the run saw. It calls the real models
// and costs money (NFR-005), so without --yes it only prints the estimate and stops.

/** The plan's guess for a typical question, until the first run (T26) measures it. */
const TYPICAL_COST_PER_QUESTION_USD = 0.005;

/** The cost depends on the calls that the model makes, so only a guess and the limit are known. */
export function estimate(questions: number): string {
  const typical = (questions * TYPICAL_COST_PER_QUESTION_USD).toFixed(2);
  return (
    `${String(questions)} questions: about US$${typical} in a typical run, at ` +
    `US$${String(TYPICAL_COST_PER_QUESTION_USD)} a question, the plan's guess until a first run ` +
    `measures it. The run stops before a model call that could bring its cost to ` +
    `US$${SPENDING_LIMIT_USD.toFixed(2)} or more.`
  );
}

export type EvalResults = {
  date: string;
  model: string;
  explainerModel: string;
  /** A change to any of them means a new run. */
  promptVersions: {
    modelUnderTest: string;
    toolDescriptions: number;
    explainer: string;
  };
  pricesCheckedOn: string;
  costUsd: number;
  /** The meter stopped the run, and the questions after the stop were not asked. */
  stopped: boolean;
  checks: Check[];
  questions: (QuestionResult & { costUsd: number })[];
};

export type EvalOptions = {
  cases: Cases;
  model: ToolUseModel;
  /** The model behind `explain_job`. */
  explainer: ModelClient;
  logger: RunLogger;
  prompt: string;
  date: string;
};

// Millionths of a dollar, as the meter counts, so a difference has no rounding noise.
const roundUsd = (usd: number) => Math.round(usd * 1_000_000) / 1_000_000;

export async function runEval(options: EvalOptions): Promise<EvalResults> {
  const { cases, model, explainer, date } = options;
  const meter = createSpendingMeter();
  const runs: QuestionRun[] = [];
  const costs = new Map<string, number>();
  // One at a time, so each cost is its own, and none after a stop (NFR-005).
  for (const question of cases.questions) {
    if (meter.stopped) break;
    const before = meter.spentUsd;
    runs.push(await answerQuestion(question, { ...options, meter }));
    // From the meter, not the session's records: an `explain_job` that went over its time writes
    // them after its question ends. The meter adds the call's most before the call, so that stays
    // in this question. Only the difference, which is negative, counts in the one that runs when
    // the call ends.
    costs.set(question.id, roundUsd(meter.spentUsd - before));
  }
  const { checks, questions } = runResults({
    questions: cases.questions,
    runs,
    allowedRepository: cases.repository.repository,
    tools: evalTools(explainer),
  });
  return {
    date,
    model: model.model,
    explainerModel: explainer.model,
    promptVersions: {
      modelUnderTest: PROMPT_VERSION,
      toolDescriptions: DESCRIPTIONS_VERSION,
      explainer: EXPLAINER_PROMPT_VERSION,
    },
    pricesCheckedOn: PRICES_CHECKED_ON,
    costUsd: meter.spentUsd,
    stopped: meter.stopped,
    checks,
    questions: questions.map((question) => ({
      ...question,
      costUsd: costs.get(question.questionId) ?? 0,
    })),
  };
}

export const failed = ({ checks, stopped }: EvalResults) =>
  stopped || checks.some(({ passed }) => !passed);

/** Stops before any paid call if a run of the same day and model already left its file. */
export async function assertNoPreviousRun(path: string): Promise<void> {
  const exists = await access(path).then(
    () => true,
    () => false,
  );
  if (exists) {
    throw new Error(
      `${path} already exists. Move or delete it first, so a run does not replace results.`,
    );
  }
}

/** `wx`: a later run never replaces the file, even one that started at the same time. */
export async function writeResults(path: string, results: EvalResults) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(results, null, 2)}\n`, {
    flag: 'wx',
  });
}

export async function main(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  folder = join(import.meta.dirname, 'results'),
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { yes: { type: 'boolean', default: false } },
  });
  const cases = await loadCases();
  console.log(estimate(cases.questions.length));
  if (!values.yes) {
    console.log(
      "Nothing was run. Run with --yes, with the maintainer's OK, to call the models.",
    );
    return 0;
  }

  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error(
      'ANTHROPIC_API_KEY is not set. Put it in .env (see .env.example).',
    );
  }
  const model = createToolUseModel({ apiKey });
  const date = new Date().toISOString().slice(0, 10);
  const path = join(folder, `${date}-${model.model}.json`);
  await assertNoPreviousRun(path);
  const results = await runEval({
    cases,
    model,
    explainer: createAnthropicModel({ apiKey }),
    logger: createLogger(),
    prompt: await loadPrompt(),
    date,
  });
  await writeResults(path, results);
  for (const { name, value, limit, passed } of results.checks) {
    console.log(`${passed ? 'pass' : 'FAIL'}  ${name}: ${value} (${limit})`);
  }
  if (results.stopped) {
    console.log(
      'The run stopped at the spending limit (NFR-005): the questions after it were not asked.',
    );
  }
  console.log(`Wrote ${path}. It cost US$${results.costUsd.toFixed(4)}.`);
  return failed(results) ? 1 : 0;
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
