/**
 * US dollars per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing.
 * Prices change, so the table carries the date it was checked, for the eval results to record.
 */
export const PRICES_CHECKED_ON = '2026-11-29';

type Rates = { input: number; output: number };

type ModelPrices = {
  standard: Rates;
  /** A prompt over this many input tokens pays `longPrompt` rates for the whole call. */
  longPromptAbove: number;
  longPrompt: Rates;
};

const PRICES = {
  'claude-haiku-5-5': {
    standard: { input: 0.1, output: 0.5 },
    longPromptAbove: 100_000,
    longPrompt: { input: 0.5, output: 2.5 },
  },
} as const satisfies Record<string, ModelPrices>;

export type PricedModel = keyof typeof PRICES;

/** What one call cost, rounded to a millionth of a dollar. Thinking is billed as output. */
export function callCostUsd(
  model: PricedModel,
  { inputTokens, outputTokens }: { inputTokens: number; outputTokens: number },
): number {
  const prices: ModelPrices = PRICES[model];
  const rates =
    inputTokens > prices.longPromptAbove ? prices.longPrompt : prices.standard;
  // Tokens times dollars per million tokens gives millionths of a dollar.
  const microdollars = inputTokens * rates.input + outputTokens * rates.output;
  return Math.round(microdollars) / 1_000_000;
}
