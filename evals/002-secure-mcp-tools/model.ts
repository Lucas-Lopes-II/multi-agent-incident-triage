import type Anthropic from '@anthropic-ai/sdk';
import {
  createMessageSender,
  MODEL,
  type AnthropicModelOptions,
  type MessageParams,
} from '../../src/model/anthropic.ts';
import { ModelCallError } from '../../src/model/client.ts';
import { callCostUsd } from '../../src/model/pricing.ts';
import type { Message, ModelTurnRequest, ToolUseModel } from './loop.ts';

// The model under test, as the plan's "Evals" section sets it. The loop gives it nothing else
// than the server's tools: `callsLeft` stays in the loop, and the prompt names the limit.

/** Each answer has at most this many tokens. Thinking is off, so they are all answer. */
export const MAX_ANSWER_TOKENS = 4_000;

/**
 * The system prompt that the API adds when tools are sent to Claude Haiku 5.5 with `tool_choice`
 * `auto`, from its tool-use page, checked on 2026-12-25.
 */
export const TOOL_USE_SYSTEM_TOKENS = 286;

/**
 * How deep the arguments of a call may be nested. The MCP client turns them into JSON, which runs
 * out of stack at about 4,400 levels, and the whole paid run would end without its file. No
 * tool's input needs more than a few levels (plan, "Evals").
 */
const MAX_ARGUMENT_DEPTH = 64;

/** Whether objects or arrays sit inside each other more than `levels` deep. It stops at the bound. */
function deeperThan(value: unknown, levels: number): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (levels === 0) return true;
  return Object.values(value).some((inner) => deeperThan(inner, levels - 1));
}

function toApiMessage(message: Message): Anthropic.MessageParam {
  if (message.role === 'user') return { role: 'user', content: message.text };
  if (message.role === 'tools') {
    return {
      role: 'user',
      content: message.answers.map(({ callId, isError, text }) => ({
        type: 'tool_result',
        tool_use_id: callId,
        content: text,
        is_error: isError,
      })),
    };
  }
  return {
    role: 'assistant',
    content: [
      // The API refuses an empty text block, which a turn of only calls has.
      ...(message.text === ''
        ? []
        : [{ type: 'text' as const, text: message.text }]),
      ...message.toolCalls.map(({ id, name, arguments: input }) => ({
        type: 'tool_use' as const,
        id,
        name,
        input,
      })),
    ],
  };
}

function turnParams({
  system,
  tools,
  messages,
}: ModelTurnRequest): MessageParams {
  return {
    max_tokens: MAX_ANSWER_TOKENS,
    // Accepted at effort `high` or below. Effort stays the model's default, as spec 001 sets it.
    thinking: { type: 'disabled' },
    output_config: { effort: 'medium' },
    system,
    // As the server lists them: its titles and annotations are not part of a tool for the API.
    tools: tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      input_schema: inputSchema,
    })),
    tool_choice: { type: 'auto' },
    messages: messages.map(toApiMessage),
  };
}

/** Claude Haiku 5.5 with the server's tools. A failed call is never sent again. */
export function createToolUseModel(
  options: AnthropicModelOptions,
): ToolUseModel {
  const { send } = createMessageSender(options);

  return {
    model: MODEL,
    maxCostUsd(request) {
      // The body as the SDK sends it. A token covers at least one byte (NFR-005).
      const body = JSON.stringify({ model: MODEL, ...turnParams(request) });
      return callCostUsd(MODEL, {
        inputTokens: Buffer.byteLength(body) + TOOL_USE_SYSTEM_TOKENS,
        outputTokens: MAX_ANSWER_TOKENS,
      });
    },
    async next(request) {
      const { message, usage } = await send(turnParams(request));
      const text = message.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('');
      const toolCalls = message.content.flatMap((block) => {
        if (block.type !== 'tool_use') return [];
        const { id, name, input } = block;
        // The answer is untrusted: the gate checks the values, the loop needs an object.
        if (
          typeof input !== 'object' ||
          input === null ||
          Array.isArray(input) ||
          deeperThan(input, MAX_ARGUMENT_DEPTH)
        ) {
          throw new ModelCallError(
            'api-error',
            `The model asked for a tool call whose arguments are not an object, or are nested deeper than ${String(MAX_ARGUMENT_DEPTH)} levels.`,
            { retryable: false, usage },
          );
        }
        return [{ id, name, arguments: input as Record<string, unknown> }];
      });
      return { text, toolCalls, usage };
    },
  };
}
