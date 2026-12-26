import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoReportError, explainLog } from '../explain.ts';
import { createLogger } from '../logging/logger.ts';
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

function errorResponse(
  status: number,
  type: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { type: 'error', error: { type, message: 'Something went wrong.' } },
    { status, headers },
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A response whose body starts like an answer, and then does what `then` says. */
function brokenResponse(
  then: (body: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"id": "msg_test", '));
      then(controller);
    },
  });
  return new Response(body, {
    headers: { 'content-type': 'application/json' },
  });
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

  it('FR-009: a refusal is never worth a retry, and its billed usage is kept', async () => {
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
      retryable: false,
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

  it('FR-009: gives the model 60 seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { model } = modelWith(() => messageResponse());

    await model.explain(request);

    expect(timeout).toHaveBeenCalledExactlyOnceWith(60_000);
  });

  it('FR-009: an answer that starts and then stalls is a timeout too', async () => {
    const stall = (_input: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(
        brokenResponse((body) => {
          init?.signal?.addEventListener('abort', () => {
            body.error(new DOMException('Aborted.', 'AbortError'));
          });
        }),
      );
    const model = createAnthropicModel({
      apiKey: 'test-key',
      fetch: stall,
      timeoutMs: 20,
    });

    const error = await failure(model.explain(request));

    expect(error).toMatchObject({ problem: 'timeout', retryable: true });
  });

  it.each([
    [
      'a connection that drops in the middle of the answer',
      () =>
        brokenResponse((body) => {
          body.error(new TypeError('terminated'));
        }),
    ],
    [
      'a JSON answer that is cut short',
      () =>
        brokenResponse((body) => {
          body.close();
        }),
    ],
    [
      "a proxy's HTML page",
      () =>
        new Response('<html>Sign in</html>', {
          headers: { 'content-type': 'text/html' },
        }),
    ],
    [
      'JSON that is not a message',
      () => Response.json({ status: 'please sign in' }),
    ],
  ])('FR-009: %s is a failed try, worth a retry', async (_name, respond) => {
    const { model } = modelWith(respond);

    const error = await failure(model.explain(request));

    expect(error).toMatchObject({ problem: 'api-error', retryable: true });
    expect(error.message).toMatch(/could not be read/);
  });

  it('FR-009: a rate limit (HTTP 429) is worth a retry', async () => {
    const { model } = modelWith(() => errorResponse(429, 'rate_limit_error'));

    const error = await failure(model.explain(request));

    expect(error).toMatchObject({ problem: 'api-error', retryable: true });
  });

  it.each([
    [429, 'rate_limit_error', true],
    [529, 'overloaded_error', true],
    [400, 'invalid_request_error', false],
  ])(
    'FR-009: passes on retry-after and x-should-retry of a failed answer (HTTP %i)',
    async (status, type, retryable) => {
      const { model } = modelWith(() =>
        errorResponse(status, type, {
          'retry-after': '7',
          'x-should-retry': 'false',
        }),
      );

      const error = await failure(model.explain(request));

      expect(error).toMatchObject({
        retryable,
        retryAfter: '7',
        shouldRetry: 'false',
      });
    },
  );

  it('FR-009: passes on no header that the failed answer does not have', async () => {
    const { model } = modelWith(() => errorResponse(429, 'rate_limit_error'));

    const error = await failure(model.explain(request));

    expect(error.retryAfter).toBeUndefined();
    expect(error.shouldRetry).toBeUndefined();
  });

  it('FR-009: a network error is worth a retry', async () => {
    const model = createAnthropicModel({
      apiKey: 'test-key',
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });

    const error = await failure(model.explain(request));

    expect(error).toMatchObject({ problem: 'api-error', retryable: true });
    expect(error.message).toMatch(/Could not reach/);
  });

  it('keeps the SDK quiet, so its debug logs never reach stdout', async () => {
    vi.stubEnv('ANTHROPIC_LOG', 'debug');
    const printed = (['debug', 'info', 'log'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    const { model } = modelWith(() => messageResponse());

    await model.explain(request);

    for (const spy of printed) expect(spy).not.toHaveBeenCalled();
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

describe('createAnthropicModel in the pipeline', () => {
  const ERROR_TYPES: Partial<Record<number, string>> = {
    400: 'invalid_request_error',
    429: 'rate_limit_error',
    529: 'overloaded_error',
  };
  type FailedAnswer = {
    answer: string;
    status: number;
    headers: Record<string, string>;
  };
  const refused = () =>
    messageResponse({
      text: '',
      stopReason: 'refusal',
      stopDetails: { type: 'refusal', category: 'cyber', explanation: null },
    });

  /** Spec 001's pipeline with the real client, on these HTTP answers in turn. */
  async function explainOn(responses: (() => Response)[]) {
    const replies = [...responses];
    const { model, calls } = modelWith(() => {
      const next = replies.shift();
      if (next === undefined) throw new Error('No HTTP answer is left.');
      return next();
    });
    // Every wait, in order, instead of a real sleep.
    const waits: number[] = [];
    const outcome = await explainLog('npm ERR! code E404', {
      model,
      logger: createLogger({ destination: { write: () => undefined } }),
      wait: (ms) => Promise.resolve(void waits.push(ms)),
    }).then(
      (report) => ({ report, error: undefined }),
      (error: unknown) => ({ report: undefined, error }),
    );
    return { ...outcome, calls: calls.length, waits };
  }

  it('FR-009: a refusal as the API sends it is never sent again, and its error keeps the category', async () => {
    const { error, calls, waits } = await explainOn([refused, messageResponse]);

    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(error).toBeInstanceOf(NoReportError);
    expect((error as Error).message).toMatch(/not sent again/);
    expect((error as Error).message).toMatch(/category: cyber/);
  });

  it.each<FailedAnswer & { waitMs: number }>([
    {
      answer: '429 with Retry-After: 3',
      status: 429,
      headers: { 'Retry-After': '3' },
      waitMs: 3_000,
    },
    {
      answer: '529 with retry-after: 10',
      status: 529,
      headers: { 'retry-after': '10' },
      waitMs: 10_000,
    },
    {
      answer: '529 with only retry-after-ms',
      status: 529,
      headers: { 'retry-after-ms': '2000' },
      waitMs: 500,
    },
    {
      answer: '429 with neither header',
      status: 429,
      headers: {},
      waitMs: 500,
    },
  ])(
    'FR-009: after a $answer, waits $waitMs ms and gives the report of the second call',
    async ({ status, headers, waitMs }) => {
      const { report, calls, waits } = await explainOn([
        () => errorResponse(status, ERROR_TYPES[status] ?? '', headers),
        messageResponse,
      ]);

      expect(calls).toBe(2);
      expect(waits).toEqual([waitMs]);
      expect(report?.status).toBe('no failure found');
    },
  );

  it.each<FailedAnswer & { message: RegExp }>([
    {
      answer: '529 with retry-after: 30',
      status: 529,
      headers: { 'retry-after': '30' },
      message: /try again in 30 seconds/i,
    },
    {
      answer: '429 with x-should-retry: false',
      status: 429,
      headers: { 'x-should-retry': 'false' },
      message: /not to send this request again/,
    },
    {
      answer: '400 with x-should-retry: true',
      status: 400,
      headers: { 'x-should-retry': 'true' },
      message: /refused the request \(HTTP 400\)/,
    },
  ])(
    'FR-009: after a $answer, ends with no wait, no second call and no report',
    async ({ status, headers, message }) => {
      const { report, error, calls, waits } = await explainOn([
        () => errorResponse(status, ERROR_TYPES[status] ?? '', headers),
        messageResponse,
      ]);

      expect(calls).toBe(1);
      expect(waits).toEqual([]);
      expect(report).toBeUndefined();
      expect((error as Error).message).toMatch(message);
    },
  );
});
