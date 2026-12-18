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

  function serve(
    request: RecordedRequest,
    init: RequestInit | undefined,
    redirectsLeft: number,
  ): Response {
    const answer = options.answer?.(request) ?? defaultAnswer(request);
    if (answer.fail) throw answer.fail;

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
      return serve(next, init, redirectsLeft - 1);
    }

    // A `Response` with one of these statuses cannot have a body, and neither can a real one.
    const noBody = [204, 205, 304].includes(status);
    return new Response(noBody ? null : (answer.body ?? ''), {
      status,
      headers: answer.headers,
    });
  }

  const fakeFetch: typeof fetch = (input, init) => {
    const request = record(input, init);
    requests.push(request);
    // A throw inside the executor becomes a rejection, as a failed `fetch` does.
    return new Promise((resolve) => {
      resolve(serve(request, init, 5));
    });
  };

  return { fetch: fakeFetch, requests };
}
