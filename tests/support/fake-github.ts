// A stand-in for `fetch` that plays GitHub. It writes down every request, so a test can prove
// what was never sent: another host, a write, or the token to the wrong place.

export interface RecordedRequest {
  url: string;
  method: string;
  /** Header names in lower case. */
  headers: Record<string, string>;
  hasBody: boolean;
}

export interface FakeAnswer {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** Raw bytes instead of `body`, for a log that is not valid text. Not with `stopHalfway`. */
  bytes?: Uint8Array;
  /** Wait this long before the headers arrive. */
  delayMs?: number;
  /**
   * Send half of the body, then go quiet (`quiet`, and closing the body never ends either) or
   * break the connection (`error`, with a message that quotes the URL and the token).
   */
  stopHalfway?: 'quiet' | 'error';
  /** The request fails before any answer, as a network error does. */
  fail?: Error;
}

export interface FakeGithubOptions {
  /** Return an answer to replace the default one, or nothing to keep it. */
  answer?: (request: RecordedRequest) => FakeAnswer | undefined;
}

const API_HOST = 'https://api.github.com';

/** The small repository that the fake serves: `acme/widgets`. */
export const FAKE_REPOSITORY = { full_name: 'acme/widgets', private: false };

function defaultAnswer(request: RecordedRequest): FakeAnswer {
  if (
    request.method === 'GET' &&
    request.url.split('?')[0] === `${API_HOST}/repos/acme/widgets`
  ) {
    return { body: JSON.stringify(FAKE_REPOSITORY) };
  }
  return { status: 404, body: JSON.stringify({ message: 'Not Found' }) };
}

function abortError(): DOMException {
  return new DOMException('This operation was aborted', 'AbortError');
}

/** Waits `ms`, and stops at once, with no timer left behind, when the signal aborts. */
function wait(
  ms: number,
  signal: AbortSignal | null | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function halfBody(
  body: string,
  mode: 'quiet' | 'error',
  request: RecordedRequest,
  signal: AbortSignal | null | undefined,
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(body.slice(0, body.length / 2)),
      );
      signal?.addEventListener('abort', () => {
        controller.error(abortError());
      });
    },
    // Called when the first half has been read: the connection breaks on the next read.
    pull(controller) {
      if (mode !== 'error') return;
      const text = `${request.url} ${request.headers['authorization'] ?? ''}`;
      controller.error(new TypeError('terminated', { cause: new Error(text) }));
    },
    // A connection that went quiet does not close when asked to. A broken one does.
    cancel: () =>
      mode === 'quiet' ? new Promise<void>(() => undefined) : undefined,
  });
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function record(
  input: string | URL | Request,
  init?: RequestInit,
): RecordedRequest {
  const request = input instanceof Request ? input : undefined;
  const headers = new Headers(init?.headers ?? request?.headers);
  return {
    url: urlOf(input),
    method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
    headers: Object.fromEntries(headers.entries()),
    hasBody: (init?.body ?? request?.body ?? null) !== null,
  };
}

export function createFakeGithub(options: FakeGithubOptions = {}) {
  const requests: RecordedRequest[] = [];

  async function serve(
    request: RecordedRequest,
    init: RequestInit | undefined,
    redirectsLeft: number,
  ): Promise<Response> {
    const answer = options.answer?.(request) ?? defaultAnswer(request);
    if (answer.fail) throw answer.fail;
    if (answer.delayMs !== undefined) await wait(answer.delayMs, init?.signal);

    const status = answer.status ?? 200;
    const location = answer.headers?.['location'];
    // Like the real `fetch`: unless the caller asks for `manual`, a redirect is followed. The
    // real one drops `authorization` when the host changes. This fake keeps every header on
    // purpose, as the worst case that the client must prevent.
    if (
      status >= 300 &&
      status < 400 &&
      location &&
      init?.redirect !== 'manual'
    ) {
      if (redirectsLeft === 0) throw new TypeError('fetch failed');
      const next = { ...request, url: location };
      requests.push(next);
      return await serve(next, init, redirectsLeft - 1);
    }

    // A `Response` with one of these statuses cannot have a body, and neither can a real one.
    const noBody = [204, 205, 304].includes(status);
    const body = answer.body ?? '';
    const content = answer.stopHalfway
      ? halfBody(body, answer.stopHalfway, request, init?.signal)
      : (answer.bytes ?? body);
    return new Response(noBody ? null : content, {
      status,
      headers: answer.headers,
    });
  }

  const fakeFetch: typeof fetch = (input, init) => {
    const request = record(input, init);
    requests.push(request);
    return serve(request, init, 5);
  };

  return { fetch: fakeFetch, requests };
}
