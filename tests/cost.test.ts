import { expect, it } from 'vitest';
import { MAX_MODEL_CALLS, explainLog } from '../src/explain.ts';
import { createLogger } from '../src/logging/logger.ts';
import { createAnthropicModel } from '../src/model/anthropic.ts';

// NFR-002: never over US$0.10 per log, and the spec's clarifications say that two worst-case calls
// stay under US$0.04. A token covers at least one byte, so the size of the request in bytes is the
// most input tokens it can have. The output can't pass max_tokens.
const LONG_PROMPT_TOKENS = 100_000;
const WORST_CASE_USD = 0.04;

// What the API may add to a request on its own, for structured outputs.
const API_OVERHEAD_TOKENS = 2_000;

type RequestBody = {
  max_tokens: number;
  system: string;
  messages: { content: string }[];
  output_config: unknown;
};

/** A model whose every answer is cut off at max_tokens, and which bills a token for each byte. */
function worstCaseModel() {
  const inputTokens: number[] = [];
  const model = createAnthropicModel({
    apiKey: 'test-key',
    fetch: (_input, init) => {
      if (typeof init?.body !== 'string') {
        throw new Error('Expected the SDK to send a JSON string body.');
      }
      const body = JSON.parse(init.body) as RequestBody;
      const text = [
        body.system,
        ...body.messages.map(({ content }) => content),
        JSON.stringify(body.output_config),
      ].join('');
      const tokens = Buffer.byteLength(text) + API_OVERHEAD_TOKENS;
      inputTokens.push(tokens);
      return Promise.resolve(
        Response.json({
          content: [{ type: 'text', text: '' }],
          stop_reason: 'max_tokens',
          usage: { input_tokens: tokens, output_tokens: body.max_tokens },
        }),
      );
    },
  });
  return { model, inputTokens };
}

it.each([
  ['plain text', 'a'.repeat(99)],
  ['symbols', '✓'.repeat(99)],
  ['emoji', '🚀'.repeat(99)],
  ['one character per line', '語'],
  ['lines over the limit', '語'.repeat(9_000)],
  ['text like our tags', '<log>'.repeat(20)],
])(
  'NFR-002: two worst-case calls on a log of %s stay under the limit',
  async (_name, line) => {
    const log = `${line}\n`.repeat(Math.ceil(200_000 / line.length));
    const { model, inputTokens } = worstCaseModel();
    const events: Record<string, unknown>[] = [];
    const logger = createLogger({
      destination: {
        write: (event: string) =>
          events.push(JSON.parse(event) as Record<string, unknown>),
      },
    });

    await expect(
      explainLog(log, { model, logger, wait: () => Promise.resolve() }),
    ).rejects.toThrow(/no valid answer/);

    expect(inputTokens).toHaveLength(MAX_MODEL_CALLS);
    expect(Math.max(...inputTokens)).toBeLessThan(LONG_PROMPT_TOKENS);
    expect(events.at(-1)?.costUsd).toBeGreaterThan(0);
    expect(events.at(-1)?.costUsd).toBeLessThan(WORST_CASE_USD);
  },
);
