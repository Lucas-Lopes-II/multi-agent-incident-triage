// A stand-in for `fetch` that plays GitHub. It writes down every request, so a test can prove
// what was never sent: another host, a write, or the token to the wrong place.

export interface RecordedRequest {
  url: string;
  method: string;
  /** Header names in lower case. */
  headers: Record<string, string>;
  hasBody: boolean;
}

export type StreamFactory = (
  signal: AbortSignal | null | undefined,
  request: RecordedRequest,
) => ReadableStream<Uint8Array>;

export interface FakeAnswer {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** Raw bytes instead of `body`, for a log that is not valid text. Not with `stopHalfway`. */
  bytes?: Uint8Array;
  /** The body, made by the test: pieces over time, an endless one, or one that breaks. */
  stream?: StreamFactory;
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

export interface PiecesLog {
  pulls: number;
  cancelled: boolean;
  aborted: boolean;
}

/**
 * A body in pieces, read one at a time. `next(i)` gives piece `i`, or nothing at the end. After
 * the last piece the body closes (`end`), goes quiet and never closes (`quiet`), or breaks with
 * an error that quotes the URL and the `authorization` value of the request (`error`). `log`
 * tells what the client did to it.
 */
export function piecesBody(
  next: (index: number) => Uint8Array | undefined,
  options: {
    delayMs?: number;
    after?: 'end' | 'quiet' | 'error';
    log?: PiecesLog;
  } = {},
): StreamFactory {
  const log = options.log ?? { pulls: 0, cancelled: false, aborted: false };
  return (signal, request) => {
    signal?.addEventListener('abort', () => {
      log.aborted = true;
    });
    let index = 0;
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (options.delayMs) await wait(options.delayMs, signal);
          log.pulls++;
          const piece = next(index++);
          if (piece) controller.enqueue(piece);
          else if (options.after === 'quiet')
            await new Promise(() => undefined);
          else if (options.after === 'error') {
            controller.error(
              new TypeError('terminated', {
                cause: new Error(
                  `${request.url} ${request.headers['authorization'] ?? ''}`,
                ),
              }),
            );
          } else controller.close();
        },
        cancel() {
          log.cancelled = true;
          return options.after === 'quiet'
            ? new Promise<void>(() => undefined)
            : undefined;
        },
      },
      { highWaterMark: 0 },
    );
  };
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
      : (answer.stream?.(init?.signal, request) ?? answer.bytes ?? body);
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

/** The answers of GitHub for a finished job of `acme/widgets` (42 by default), whose log is `logText`. */
export function jobLogAnswer(
  logText: string,
  jobId = 42,
): (request: RecordedRequest) => FakeAnswer | undefined {
  const jobUrl = `${API_HOST}/repos/acme/widgets/actions/jobs/${String(jobId)}`;
  const LOG_LINK = `https://storage.example.test/logs/${String(jobId)}?sig=fake-download-link`;
  return (request) => {
    if (request.url === jobUrl) {
      return {
        body: JSON.stringify({
          id: jobId,
          status: 'completed',
          conclusion: 'failure',
          url: jobUrl,
          name: 'build',
          run_id: 7,
          head_branch: 'main',
          steps: [],
        }),
      };
    }
    if (request.url === `${jobUrl}/logs`) {
      return { status: 302, headers: { location: LOG_LINK } };
    }
    if (request.url === LOG_LINK) return { body: logText };
    return undefined;
  };
}

type Json = Record<string, unknown>;

/**
 * Whose code a run built: the repository's own, unless `head_repository` is replaced with another
 * id, as for a pull request from a fork, or with null, as GitHub does for some old ones.
 */
export const OWN_RUN = { repository: { id: 1 }, head_repository: { id: 1 } };

export interface FakeRuns {
  failure?: Json[];
  timedOut?: Json[];
  /** The jobs of each run, by its id. `count` replaces the count that each page gives. */
  jobs?: Record<number, { list: Json[]; count?: number }>;
  /** The name of each workflow, by its id. Any other workflow answers 404. */
  workflows?: Record<number, string>;
}

const ACTIONS_PATH = '/repos/acme/widgets/actions';

/** The answers of GitHub for the failed runs of `acme/widgets`, read in pages as asked. */
export function failedRunsAnswer(
  runs: FakeRuns,
): (request: RecordedRequest) => FakeAnswer | undefined {
  return (request) => {
    const url = new URL(request.url);
    if (url.origin !== API_HOST) return undefined;
    const path = url.pathname;
    const size = Number(url.searchParams.get('per_page'));
    const json = (body: Json) => ({ body: JSON.stringify(body) });
    if (path === `${ACTIONS_PATH}/runs`) {
      const status = url.searchParams.get('status');
      const list = status === 'timed_out' ? runs.timedOut : runs.failure;
      return json({ workflow_runs: (list ?? []).slice(0, size) });
    }
    const runId = /^\/repos\/acme\/widgets\/actions\/runs\/(\d+)\/jobs$/.exec(
      path,
    )?.[1];
    if (runId !== undefined) {
      const { list, count } = runs.jobs?.[Number(runId)] ?? { list: [] };
      const from = (Number(url.searchParams.get('page')) - 1) * size;
      return json({
        total_count: count ?? list.length,
        jobs: list.slice(from, from + size),
      });
    }
    const workflowId =
      /^\/repos\/acme\/widgets\/actions\/workflows\/(\d+)$/.exec(path)?.[1];
    const name = runs.workflows?.[Number(workflowId)];
    return name === undefined ? undefined : json({ name });
  };
}
