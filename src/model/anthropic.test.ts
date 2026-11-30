import { describe, expect, it } from 'vitest';
import { createAnthropicModel } from './anthropic.ts';
import { ModelCallError, type ModelRequest } from './client.ts';

// No network: a stub stands in for fetch, so these tests run the real SDK on canned HTTP
// responses, and they can check the exact request the SDK would send.

const request: ModelRequest = {
  system: 'Explain the log.',
  user: 'You see the whole log: lines 1 to 1.\n\n<log>\n1\tok\n</log>',
};

const answer = {
  status: 'no failure found',
  summary: 'Every step passed.',
  confidence: 'high',
};

type MessageFields = {
  text?: string;
  stopReason?: string;
  stopDetails?: unknown;
};

function messageResponse({
  text = JSON.stringify(answer),
  stopReason = 'end_turn',
  stopDetails = null,
}: MessageFields = {}): Response {
  return Response.json({
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    // Thinking comes first, with its text left out, as the API returns it by default.
    content: [
      { type: 'thinking', thinking: '', signature: 'signature' },
      { type: 'text', text },
    ],
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: stopDetails,
    usage: {
      input_tokens: 30_000,
      output_tokens: 2_000,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  });
}

function errorResponse(status: number, type: string): Response {
  return Response.json(
    { type: 'error', error: { type, message: 'Something went wrong.' } },
    { status },
  );
}

function stubFetch(respond: () => Response) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body !== 'string') {
      throw new Error('Expected the SDK to send a JSON string body.');
    }
    calls.push({
      url: input instanceof Request ? input.url : String(input),
      body: JSON.parse(init.body) as Record<string, unknown>,
    });
    return Promise.resolve(respond());
  };
  return { fetch, calls };
}

function modelWith(respond: () => Response) {
  const stub = stubFetch(respond);
  const model = createAnthropicModel({ apiKey: 'test-key', fetch: stub.fetch });
  return { model, calls: stub.calls };
}

async function failure(promise: Promise<unknown>): Promise<ModelCallError> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof ModelCallError)) {
    throw new Error('Expected the call to fail with a ModelCallError.');
  }
  return error;
}

describe('createAnthropicModel', () => {
  it('sends the prompt, the log and the answer schema to Claude Haiku 5.5, at medium effort', async () => {
    const { model, calls } = modelWith(() => messageResponse());

    await model.explain(request);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0]?.body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 16_000,
      system: request.system,
      messages: [{ role: 'user', content: request.user }],
      output_config: {
        effort: 'medium',
        format: {
          type: 'json_schema',
          schema: { anyOf: expect.any(Array) as unknown },
        },
      },
    });
  });

  it('sends a schema without $defs, which the API rejects beside anyOf', async () => {
    const { model, calls } = modelWith(() => messageResponse());

    await model.explain(request);

    // The real API answered HTTP 400: "For 'anyOf', '$defs' is not supported".
    const { format } = calls[0]?.body.output_config as { format: unknown };
    expect(JSON.stringify(format)).not.toMatch(/\$defs|\$ref/);
  });

  it('returns the answer as parsed JSON, skipping the thinking, with its tokens and cost', async () => {
    const { model } = modelWith(() => messageResponse());

    await expect(model.explain(request)).resolves.toEqual({
      answer,
      usage: { inputTokens: 30_000, outputTokens: 2_000, costUsd: 0.004 },
    });
  });

  it('returns an answer that is not JSON as plain text, for the pipeline to reject', async () => {
    const { model } = modelWith(() => messageResponse({ text: 'Sorry.' }));

    await expect(model.explain(request)).resolves.toMatchObject({
      answer: 'Sorry.',
    });
  });

  it('NFR-003: makes one HTTP call per try, because the SDK does not retry on its own', async () => {
    const { model, calls } = modelWith(() =>
      errorResponse(529, 'overloaded_error'),
    );

    const error = await failure(model.explain(request));

    expect(calls).toHaveLength(1);
    expect(error).toMatchObject({ problem: 'api-error', retryable: true });
  });

  it('FR-009: a refusal is a failed try, and its billed usage is kept', async () => {
    const { model } = modelWith(() =>
      messageResponse({
        text: '',
        stopReason: 'refusal',
        stopDetails: { type: 'refusal', category: null, explanation: null },
      }),
    );

    const error = await failure(model.explain(request));

    expect(error).toMatchObject({
      problem: 'refusal',
      retryable: true,
      usage: { inputTokens: 30_000, outputTokens: 2_000, costUsd: 0.004 },
    });
  });

  it('FR-009: an answer cut off by the token limit is a failed try', async () => {
    const { model } = modelWith(() =>
      messageResponse({ text: '{"status": "fail', stopReason: 'max_tokens' }),
    );

    const error = await failure(model.explain(request));

    expect(error).toMatchObject({ problem: 'cut-off', retryable: true });
  });

  it('FR-009: no answer within the time limit is a timeout', async () => {
    const hang = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The request was aborted.', 'AbortError'));
        });
      });
    const model = createAnthropicModel({
      apiKey: 'test-key',
      fetch: hang,
      timeoutMs: 20,
    });

    const error = await failure(model.explain(request));

    expect(error).toMatchObject({ problem: 'timeout', retryable: true });
  });

  it.each([
    [401, 'authentication_error', /ANTHROPIC_API_KEY/],
    [400, 'invalid_request_error', /HTTP 400/],
  ])(
    'does not retry an API error that another try cannot fix (HTTP %i)',
    async (status, type, message) => {
      const { model } = modelWith(() => errorResponse(status, type));

      const error = await failure(model.explain(request));

      expect(error).toMatchObject({ problem: 'api-error', retryable: false });
      expect(error.message).toMatch(message);
    },
  );

  it.each([
    [
      {
        message: 'Your credit balance is too low to access the Anthropic API.',
      },
      'The Anthropic API refused the request (HTTP 400): Your credit balance is too low to access the Anthropic API.',
    ],
    [{}, 'The Anthropic API refused the request (HTTP 400).'],
  ])(
    "adds the API's reason for refusing a request, when it gives one: %j",
    async (reason, expected) => {
      const { model } = modelWith(() =>
        Response.json(
          {
            type: 'error',
            error: { type: 'invalid_request_error', ...reason },
          },
          { status: 400 },
        ),
      );

      const error = await failure(model.explain(request));

      expect(error.message).toBe(expected);
    },
  );
});
