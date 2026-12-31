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
export const MAX_TOKENS = 16_000;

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

/** What a call sends, but the model, which is always `MODEL`. */
export type MessageParams = Omit<
  Anthropic.MessageCreateParamsNonStreaming,
  'model'
>;

/**
 * Sends one request to Claude Haiku 5.5. Every way that a call ends without an answer to read,
 * a refusal and a cut answer included, is a ModelCallError.
 */
export function createMessageSender({
  apiKey,
  timeoutMs = MODEL_TIMEOUT_MS,
  fetch,
}: AnthropicModelOptions) {
  // The caller owns any retry: spec 001's pipeline makes one, the tool-use eval none. The SDK's
  // own retries would add calls beyond the two that NFR-003 allows. Its logs are off because
  // ANTHROPIC_LOG=debug prints the prompt on stdout, which must hold only the report.
  const client = new Anthropic({
    apiKey,
    maxRetries: 0,
    logLevel: 'off',
    fetch,
  });

  return {
    send: async (
      params: MessageParams,
    ): Promise<{ message: Anthropic.Message; usage: ModelUsage }> => {
      // The SDK's own timeout stops counting when the response headers arrive. This one also
      // covers the body, so an answer that stalls halfway counts as a failed try.
      const timeLimit = AbortSignal.timeout(timeoutMs);
      let message;
      try {
        message = await client.messages.create(
          { model: MODEL, ...params },
          { signal: timeLimit },
        );
      } catch (error) {
        if (timeLimit.aborted) {
          throw new ModelCallError(
            'timeout',
            `The model did not answer within ${String(timeoutMs / 1000)} seconds.`,
            { retryable: true, cause: error },
          );
        }
        throw toModelCallError(error);
      }
      if (!isMessage(message)) {
        throw unreadableAnswer();
      }

      const usage = usageOf(message.usage);
      if (message.stop_reason === 'refusal') {
        const category = message.stop_details?.category;
        throw new ModelCallError(
          'refusal',
          `The model declined to answer${category ? ` (category: ${category})` : ''}.`,
          // The same request is likely to be refused again, at a cost each time (FR-009).
          { retryable: false, usage },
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
      return { message, usage };
    },
  };
}

/** Claude Haiku 5.5 through the official SDK, with structured outputs. */
export function createAnthropicModel(
  options: AnthropicModelOptions,
): ModelClient {
  const { send } = createMessageSender(options);

  return {
    model: MODEL,
    async explain(request: ModelRequest) {
      const { message, usage } = await send({
        max_tokens: MAX_TOKENS,
        output_config: { effort: 'medium', format: ANSWER_FORMAT },
        system: request.system,
        messages: [{ role: 'user', content: request.user }],
      });

      // The answer is the text after any thinking blocks.
      const text = message.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('');
      return { answer: parseJson(text), usage };
    },
  };
}

// The SDK returns whatever the server sent, such as a proxy's HTML page, typed as a message.
function isMessage(value: unknown): value is Anthropic.Message {
  return (
    typeof value === 'object' &&
    value !== null &&
    'content' in value &&
    Array.isArray(value.content) &&
    'usage' in value
  );
}

function unreadableAnswer(cause?: unknown): ModelCallError {
  return new ModelCallError(
    'api-error',
    "The Anthropic API's answer could not be read: the connection dropped, or something else " +
      'answered, such as a proxy. Check the network connection.',
    { retryable: true, cause },
  );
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

/** Says whether another try could work. Any other error is a bug, so it passes through. */
function toModelCallError(error: unknown): unknown {
  // Reading the body failed: fetch throws a TypeError when the connection drops, and a
  // SyntaxError when the body isn't JSON. The SDK passes both on as they are.
  if (error instanceof TypeError || error instanceof SyntaxError) {
    return unreadableAnswer(error);
  }
  // Subclasses before their parents: a connection error is an API error too.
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
      { retryable: false, ...retryHeaders(error), cause: error },
    );
  }
  if (
    error instanceof Anthropic.RateLimitError ||
    error instanceof Anthropic.InternalServerError
  ) {
    return new ModelCallError(
      'api-error',
      `The Anthropic API is busy or failing (HTTP ${String(error.status)}). Try again in a few minutes.`,
      { retryable: true, ...retryHeaders(error), cause: error },
    );
  }
  if (error instanceof Anthropic.APIError) {
    // Only the API's reason, such as a low credit balance or a schema it doesn't support,
    // tells the person what to fix.
    const reason = error.apiMessage ? `: ${error.apiMessage}` : '.';
    return new ModelCallError(
      'api-error',
      `The Anthropic API refused the request (HTTP ${String(error.status)})${reason}`,
      { retryable: false, ...retryHeaders(error), cause: error },
    );
  }
  return error;
}

// Our client turns the SDK's retries off, so the API's advice on when to try again is passed
// on as it came, and the pipeline decides (FR-009).
function retryHeaders({ headers }: { headers: Headers | undefined }) {
  return {
    retryAfter: headers?.get('retry-after') ?? undefined,
    shouldRetry: headers?.get('x-should-retry') ?? undefined,
  };
}
