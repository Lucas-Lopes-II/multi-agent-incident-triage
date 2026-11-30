import Anthropic from '@anthropic-ai/sdk';
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema';
import { z } from 'zod';
import { ModelAnswer } from '../report/schema.ts';
import {
  ModelCallError,
  type ModelClient,
  type ModelRequest,
  type ModelUsage,
} from './client.ts';
import { callCostUsd, type PricedModel } from './pricing.ts';

export const MODEL: PricedModel = 'claude-haiku-5-5';

/** An answer that takes longer counts as a failed try (FR-009). */
export const MODEL_TIMEOUT_MS = 60_000;

// Room for the model's thinking and its answer, which together take about 1,000 to 4,000
// tokens. An answer that reaches the limit is cut off, and counts as a failed try.
const MAX_TOKENS = 16_000;

// The answer's JSON Schema, built once. The SDK moves the limits that structured outputs
// can't enforce, such as "at most 5 evidence lines", into descriptions; the pipeline checks
// them when it validates the answer. Parts used more than once, like the confidence, are
// written out in place: the SDK's zodOutputFormat moves them into $defs, and the API rejects
// $defs beside the top-level anyOf of our three answer shapes.
const ANSWER_FORMAT = {
  type: 'json_schema',
  schema: transformJSONSchema(
    z.toJSONSchema(ModelAnswer, { reused: 'inline' }),
  ),
} as const;

export type AnthropicModelOptions = {
  apiKey: string;
  /** The default is the 60 seconds of FR-009. Tests make it short. */
  timeoutMs?: number;
  /** Tests replace the network with a stub. The default is the global fetch. */
  fetch?: typeof fetch;
};

/** Claude Haiku 5.5 through the official SDK, with structured outputs. */
export function createAnthropicModel({
  apiKey,
  timeoutMs = MODEL_TIMEOUT_MS,
  fetch,
}: AnthropicModelOptions): ModelClient {
  // The pipeline owns the single retry. The SDK's own retries would add calls beyond the
  // two that NFR-003 allows.
  const client = new Anthropic({
    apiKey,
    maxRetries: 0,
    timeout: timeoutMs,
    fetch,
  });

  return {
    model: MODEL,
    async explain(request: ModelRequest) {
      let message;
      try {
        message = await client.messages.create({
          model: MODEL,
          max_tokens: MAX_TOKENS,
          output_config: { effort: 'medium', format: ANSWER_FORMAT },
          system: request.system,
          messages: [{ role: 'user', content: request.user }],
        });
      } catch (error) {
        throw toModelCallError(error, timeoutMs);
      }

      const usage = usageOf(message.usage);
      if (message.stop_reason === 'refusal') {
        const category = message.stop_details?.category;
        throw new ModelCallError(
          'refusal',
          `The model declined to answer${category ? ` (category: ${category})` : ''}.`,
          { retryable: true, usage },
        );
      }
      if (
        message.stop_reason === 'max_tokens' ||
        message.stop_reason === 'model_context_window_exceeded'
      ) {
        throw new ModelCallError(
          'cut-off',
          `The answer was cut off before it ended (stop reason: ${message.stop_reason}).`,
          { retryable: true, usage },
        );
      }

      // The answer is the text after any thinking blocks.
      const text = message.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('');
      return { answer: parseJson(text), usage };
    },
  };
}

// The pipeline checks the answer against the schema. Text that isn't JSON is passed on as it
// is, so it fails that check and the call is retried.
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function usageOf(usage: Anthropic.Usage): ModelUsage {
  // output_tokens includes the thinking: it is the total the API bills.
  const tokens = {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
  };
  return { ...tokens, costUsd: callCostUsd(MODEL, tokens) };
}

/** Says whether another try could work. An error that isn't from the API is a bug, so it passes through. */
function toModelCallError(error: unknown, timeoutMs: number): unknown {
  // Subclasses before their parents: a timeout is a connection error, and both are API errors.
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new ModelCallError(
      'timeout',
      `The model did not answer within ${String(timeoutMs / 1000)} seconds.`,
      { retryable: true, cause: error },
    );
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ModelCallError(
      'api-error',
      'Could not reach the Anthropic API. Check the network connection.',
      { retryable: true, cause: error },
    );
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return new ModelCallError(
      'api-error',
      'The Anthropic API rejected the API key. Check ANTHROPIC_API_KEY.',
      { retryable: false, cause: error },
    );
  }
  if (
    error instanceof Anthropic.RateLimitError ||
    error instanceof Anthropic.InternalServerError
  ) {
    return new ModelCallError(
      'api-error',
      `The Anthropic API is busy or failing (HTTP ${String(error.status)}). Try again in a few minutes.`,
      { retryable: true, cause: error },
    );
  }
  if (error instanceof Anthropic.APIError) {
    // Only the API's reason, such as a low credit balance or a schema it doesn't support,
    // tells the person what to fix.
    const reason = error.apiMessage ? `: ${error.apiMessage}` : '.';
    return new ModelCallError(
      'api-error',
      `The Anthropic API refused the request (HTTP ${String(error.status)})${reason}`,
      { retryable: false, cause: error },
    );
  }
  return error;
}
