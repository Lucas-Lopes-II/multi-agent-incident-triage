import { afterEach, describe, expect, it, vi } from 'vitest';
import { callCostUsd } from '../../src/model/pricing.ts';
import type { ModelTurnRequest } from './loop.ts';
import {
  createToolUseModel,
  MAX_ANSWER_TOKENS,
  TOOL_USE_SYSTEM_TOKENS,
} from './model.ts';

// No network: a stub stands in for fetch, so the real SDK runs on canned HTTP answers.

const tool = {
  name: 'read_job_log',
  title: 'Read a job log',
  description: 'Reads one page of a job log.',
  inputSchema: {
    type: 'object' as const,
    properties: { jobId: { type: 'number' } },
  },
  annotations: { readOnlyHint: true },
};
const asked = {
  type: 'tool_use',
  id: 'toolu_1',
  name: 'read_job_log',
  input: { jobId: 7 },
};
// Each é takes two bytes, so 50 of them add 5 millionths of a dollar to the most.
const text = { type: 'text', text: 'Let me read.' };
const question = `Why did run 5110 fail? ${'é'.repeat(50)}`;

const request: ModelTurnRequest = {
  system: 'Answer with the tools.',
  tools: [tool],
  messages: [
    { role: 'user', text: question },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        { id: 'toolu_1', name: 'read_job_log', arguments: { jobId: 7 } },
      ],
    },
    {
      role: 'tools',
      answers: [{ callId: 'toolu_1', isError: true, text: 'Not found.' }],
    },
  ],
  callsLeft: 4,
};

/** `levels` arrays around a number, one inside the other. */
function nested(levels: number): unknown {
  let value: unknown = 7;
  for (let level = 0; level < levels; level += 1) value = [value];
  return value;
}

const answer =
  (stop_reason: string, content: unknown[] = []) =>
  () =>
    Response.json({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content,
      stop_reason,
      stop_sequence: null,
      usage: { input_tokens: 2_000, output_tokens: 300 },
    });

function modelOn(respond: () => Response) {
  const bodies: string[] = [];
  const model = createToolUseModel({
    apiKey: 'test-key',
    fetch: (_input, init) => {
      bodies.push(typeof init?.body === 'string' ? init.body : '');
      return Promise.resolve(respond());
    },
  });
  return { model, bodies };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the model under test', () => {
  it('sends the tools as the server lists them, with 4,000 tokens, no thinking and 60 s', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { model, bodies } = modelOn(answer('end_turn'));

    await model.next(request);

    expect(timeout).toHaveBeenCalledExactlyOnceWith(60_000);
    expect(JSON.parse(bodies[0] ?? '')).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 4_000,
      thinking: { type: 'disabled' },
      output_config: { effort: 'medium' },
      system: request.system,
      tools: [
        {
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema,
        },
      ],
      tool_choice: { type: 'auto' },
      messages: [
        { role: 'user', content: question },
        { role: 'assistant', content: [asked] },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_1',
              content: 'Not found.',
              is_error: true,
            },
          ],
        },
      ],
    });
  });

  it('returns the text, the calls and the usage of an answer', async () => {
    const { model } = modelOn(answer('tool_use', [text, asked]));

    await expect(model.next(request)).resolves.toEqual({
      text: 'Let me read.',
      toolCalls: [
        { id: 'toolu_1', name: 'read_job_log', arguments: { jobId: 7 } },
      ],
      usage: { inputTokens: 2_000, outputTokens: 300, costUsd: 0.00035 },
    });
  });

  it('NFR-005: its most is the bytes of the body that the API gets, the tools prompt and 4,000 tokens', async () => {
    const { model, bodies } = modelOn(answer('end_turn'));

    const most = model.maxCostUsd(request);
    await model.next(request);

    const bytes = Buffer.byteLength(bodies[0] ?? '');
    expect(bytes).toBeGreaterThan(bodies[0]?.length ?? 0);
    const inputTokens = bytes + TOOL_USE_SYSTEM_TOKENS;
    expect(most).toBe(
      callCostUsd('claude-haiku-5-5', {
        inputTokens,
        outputTokens: MAX_ANSWER_TOKENS,
      }),
    );
  });

  it('NFR-005: prices the whole call at the long-prompt rate once its bytes pass 100,000', async () => {
    // 60,000 characters of two bytes each: under 100,000 characters, over 100,000 bytes.
    const long: ModelTurnRequest = {
      ...request,
      messages: [{ role: 'user', text: 'é'.repeat(60_000) }],
    };
    const { model, bodies } = modelOn(answer('end_turn'));

    const most = model.maxCostUsd(long);
    await model.next(long);

    const inputTokens = Buffer.byteLength(bodies[0] ?? '') + 286;
    expect(inputTokens).toBeGreaterThan(100_000);
    // US$0.50 and US$2.50 per million tokens, against US$0.10 and US$0.50 below the line.
    expect(most).toBe(Math.round(inputTokens * 0.5 + 4_000 * 2.5) / 1_000_000);
  });

  it.each([
    ['a refusal', answer('refusal'), 'refusal'],
    // A cut answer can already hold a call, which may be half written: it never reaches the loop.
    ['a cut answer', answer('max_tokens', [text, asked]), 'cut-off'],
    [
      'a full context window',
      answer('model_context_window_exceeded', [text, asked]),
      'cut-off',
    ],
    [
      'an API error',
      () =>
        Response.json(
          { type: 'error', error: { type: 'api_error' } },
          { status: 500 },
        ),
      'api-error',
    ],
    ...[[7], null, '7'].map((input): [string, () => Response, string] => [
      `arguments ${JSON.stringify(input)}, which are not an object`,
      answer('tool_use', [{ ...asked, input }]),
      'api-error',
    ]),
    [
      'arguments nested 65 levels deep',
      answer('tool_use', [{ ...asked, input: { jobId: nested(64) } }]),
      'api-error',
    ],
  ])(
    'names %s as the problem, and sends nothing again',
    async (_name, respond, problem) => {
      const { model, bodies } = modelOn(respond);

      await expect(model.next(request)).rejects.toMatchObject({
        name: 'ModelCallError',
        problem,
      });
      expect(bodies).toHaveLength(1);
    },
  );

  it('takes a call whose arguments are nested 64 levels deep', async () => {
    const input = { jobId: nested(63) };
    const { model } = modelOn(answer('tool_use', [{ ...asked, input }]));
    const turn = await model.next(request);
    expect(turn.toolCalls[0]?.arguments).toEqual(input);
  });

  it('names a call over its time limit a timeout', async () => {
    const model = createToolUseModel({
      apiKey: 'test-key',
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted.', 'AbortError'));
          });
        }),
    });

    await expect(model.next(request)).rejects.toMatchObject({
      problem: 'timeout',
    });
  });
});
