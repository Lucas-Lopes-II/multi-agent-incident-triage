import { MAX_TOKENS, MODEL } from '../../src/model/anthropic.ts';
import {
  ModelCallError,
  type ModelClient,
  type ModelUsage,
} from '../../src/model/client.ts';
import { callCostUsd } from '../../src/model/pricing.ts';
import type { ToolUseModel } from './loop.ts';

/** NFR-005: a full run of the tool-use eval costs under this. */
export const SPENDING_LIMIT_USD = 0.5;

/** Spec 001's context budget keeps a request to the explainer under this many tokens. */
export const EXPLAINER_MAX_INPUT_TOKENS = 100_000;

/** The most that one call of the model behind `explain_job` costs, from spec 001's limits. */
export const EXPLAINER_MAX_COST_USD = callCostUsd(MODEL, {
  inputTokens: EXPLAINER_MAX_INPUT_TOKENS,
  outputTokens: MAX_TOKENS,
});

/** A model call that the meter refused. The run asks no more questions (plan: "Evals"). */
export class SpendingLimitError extends Error {
  constructor() {
    super(
      `The eval stopped before a model call that could bring its cost to US$${SPENDING_LIMIT_USD.toFixed(2)} or more (NFR-005).`,
    );
    this.name = 'SpendingLimitError';
  }
}

/** One meter for the whole run, around every model that it calls. */
export type SpendingMeter = {
  readonly spentUsd: number;
  /** Set by the first call that the meter refuses, and never cleared. */
  readonly stopped: boolean;
  toolUseModel(model: ToolUseModel): ToolUseModel;
  explainer(model: ModelClient): ModelClient;
};

// Millionths of a dollar, which `callCostUsd` rounds to, so that sums are exact.
const micro = (usd: number) => Math.round(usd * 1_000_000);

export function createSpendingMeter(): SpendingMeter {
  const limit = micro(SPENDING_LIMIT_USD);
  let spent = 0;
  let stopped = false;

  async function metered<Reply>(
    mostUsd: number,
    call: () => Promise<Reply>,
    usageOf: (reply: Reply) => ModelUsage,
  ): Promise<Reply> {
    const most = micro(mostUsd);
    // The usage comes from the API's answer: a cost that isn't a number of 0 or more counts as
    // none, so the call keeps its most.
    const costOf = (usage: ModelUsage | undefined) =>
      usage !== undefined &&
      Number.isFinite(usage.costUsd) &&
      usage.costUsd >= 0
        ? micro(usage.costUsd)
        : most;
    // Added before the call, so calls that run at the same time can't pass the limit together.
    // Written to refuse a sum that is not a number too.
    if (stopped || !(spent + most < limit)) {
      stopped = true;
      throw new SpendingLimitError();
    }
    spent += most;
    let reply: Reply;
    try {
      reply = await call();
    } catch (error) {
      // A call that ends without saying what it used can still be billed, so it keeps the most.
      if (error instanceof ModelCallError) spent += costOf(error.usage) - most;
      throw error;
    }
    spent += costOf(usageOf(reply)) - most;
    return reply;
  }

  return {
    get spentUsd() {
      return spent / 1_000_000;
    },
    get stopped() {
      return stopped;
    },
    toolUseModel: (model) => ({
      model: model.model,
      maxCostUsd: (request) => model.maxCostUsd(request),
      next: (request) =>
        metered(
          model.maxCostUsd(request),
          () => model.next(request),
          (turn) => turn.usage,
        ),
    }),
    explainer: (model) => ({
      model: model.model,
      explain: (request) =>
        metered(
          EXPLAINER_MAX_COST_USD,
          () => model.explain(request),
          (reply) => reply.usage,
        ),
    }),
  };
}
