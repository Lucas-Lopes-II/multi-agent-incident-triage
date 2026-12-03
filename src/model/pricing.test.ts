import { describe, expect, it } from 'vitest';
import { callCostUsd } from './pricing.ts';

describe('callCostUsd', () => {
  it('NFR-002: prices a call from the dated table', () => {
    // 30,000 × US$0.10 and 2,000 × US$0.50, per million tokens.
    expect(
      callCostUsd('claude-haiku-5-5', {
        inputTokens: 30_000,
        outputTokens: 2_000,
      }),
    ).toBe(0.004);
  });

  it('NFR-002: a prompt over 100,000 tokens pays the higher prices for the whole call', () => {
    const output = { outputTokens: 1_000 };

    expect(
      callCostUsd('claude-haiku-5-5', { inputTokens: 100_000, ...output }),
    ).toBe(0.0105);
    expect(
      callCostUsd('claude-haiku-5-5', { inputTokens: 200_000, ...output }),
    ).toBe(0.1025);
  });
});
