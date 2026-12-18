import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFakeGithub,
  FAKE_REPOSITORY,
  type FakeGithubOptions,
} from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { createGithubClient, GithubRequestError } from './client.ts';

const token = fakeSecrets.githubToken();

function setup(options?: FakeGithubOptions) {
  const github = createFakeGithub(options);
  const client = createGithubClient({ token, fetch: github.fetch });
  return { github, client };
}

async function failureOf(
  promise: Promise<unknown>,
): Promise<GithubRequestError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(GithubRequestError);
  return error as GithubRequestError;
}

function expectNothingLeaks(caught: GithubRequestError): void {
  const everything = [
    caught.message,
    String(caught),
    caught.stack ?? '',
    JSON.stringify(caught, Object.getOwnPropertyNames(caught)),
  ].join('\n');
  for (const forbidden of [
    token,
    'secret-words',
    'secret-download-link',
    'api.github.com',
    'https://',
  ]) {
    expect(everything).not.toContain(forbidden);
  }
  expect(caught.cause).toBeUndefined();
  expect(Object.getOwnPropertyNames(caught).sort()).toEqual(
    ['failure', 'message', 'name', 'stack', 'status'].sort(),
  );
}

describe('a read request', () => {
  it('asks api.github.com with GET, no body and the token, and returns the JSON', async () => {
    const { github, client } = setup();

    await expect(client.get(['repos', 'acme', 'widgets'])).resolves.toEqual(
      FAKE_REPOSITORY,
    );

    expect(github.requests).toHaveLength(1);
    const [request] = github.requests;
    expect(request?.url).toBe('https://api.github.com/repos/acme/widgets');
    expect(request?.method).toBe('GET');
    expect(request?.hasBody).toBe(false);
    expect(request?.headers['authorization']).toBe(`Bearer ${token}`);
    expect(request?.headers['accept']).toBe('application/vnd.github+json');
    expect(request?.headers['user-agent']).toBe('multi-agent-incident-triage');
    expect(request?.headers['x-github-api-version']).toBe('2026-03-10');
    expect(Object.keys(client)).toEqual(['get']);
  });

  it('adds query values, encoded, and stays on the API host', async () => {
    const { github, client } = setup({ answer: () => ({ body: '{}' }) });

    await client.get(['repos', 'acme', 'widgets', 'actions', 'runs'], {
      branch: 'a&b=c#d/../@evil.example',
      per_page: '25',
    });

    const url = new URL(github.requests[0]?.url ?? '');
    expect(url.origin).toBe('https://api.github.com');
    expect(url.pathname).toBe('/repos/acme/widgets/actions/runs');
    expect([...url.searchParams.entries()]).toEqual([
      ['branch', 'a&b=c#d/../@evil.example'],
      ['per_page', '25'],
    ]);
  });
});

describe('answers other than a 200 with JSON', () => {
  it.each([
    ['another repository whose name starts the same', 'widgets-other'],
    ['a job that does not exist', 'widgets/actions/jobs/999'],
  ])('gets a 404 for %s', async (_name, path) => {
    const { client } = setup();

    const error = await failureOf(
      client.get(['repos', 'acme', ...path.split('/')]),
    );

    expect(error.status).toBe(404);
  });

  it.each([
    ['204 as an answer that is not JSON', 204, 'invalid-answer'],
    ['304 as a redirect', 304, 'redirect'],
  ])('reads a %s', async (_name, status, failure) => {
    const { client } = setup({ answer: () => ({ status }) });

    const error = await failureOf(client.get(['repos', 'acme', 'widgets']));

    expect(error.failure).toBe(failure);
  });
});

describe('the path is input too', () => {
  const hostile: [string, string[]][] = [
    ['going up a folder', ['repos', '..', 'widgets']],
    ['a single dot', ['repos', '.', 'widgets']],
    ['going up, encoded', ['repos', '%2E%2e', 'widgets']],
    ['a slash in a segment', ['repos', 'acme/../../admin']],
    ['an encoded slash', ['repos', 'acme%2fwidgets']],
    ['a backslash', ['repos', 'acme\\..\\admin']],
    ['a full URL', ['https://evil.example/x']],
    ['userinfo that moves the host', ['repos', '@evil.example']],
    ['a query mark', ['repos', 'acme', 'widgets?admin=1']],
    ['a fragment', ['repos', 'acme', 'widgets#x']],
    ['a line break', ['repos', 'acme\r\nHost: evil.example']],
    ['a look-alike letter', ['repos', 'ａcme']],
    ['an empty segment', ['repos', '', 'widgets']],
    ['an overlong segment', ['repos', 'a'.repeat(101)]],
    ['no segments', []],
  ];

  it.each(hostile)('refuses %s before any request', async (_name, segments) => {
    const { github, client } = setup();

    const error = await failureOf(client.get(segments));

    expect(error.failure).toBe('bad-path');
    expect(github.requests).toEqual([]);
  });

  it.each([
    ['a slash', { 'a/b': '1' }],
    ['an ampersand', { 'a&b': '1' }],
    ['an empty name', { '': '1' }],
    ['capital letters', { Branch: '1' }],
  ])('refuses a query name with %s', async (_name, query) => {
    const { github, client } = setup();

    const error = await failureOf(
      client.get(['repos', 'acme', 'widgets'], query),
    );

    expect(error.failure).toBe('bad-path');
    expect(github.requests).toEqual([]);
  });
});

const githubText = 'Bad credentials: GitHub says secret-words-from-github';
const link = 'https://logs.example.net/secret-download-link';

describe('redirects', () => {
  it('does not follow one, and sends nothing to the other host', async () => {
    const { github, client } = setup({
      answer: () => ({ status: 302, headers: { location: link } }),
    });

    const error = await failureOf(client.get(['repos', 'acme', 'widgets']));

    expect(error.failure).toBe('redirect');
    expect(github.requests.map((r) => r.url)).toEqual([
      'https://api.github.com/repos/acme/widgets',
    ]);
  });
});

describe('errors never hold the token, a URL or GitHub text', () => {
  const cases: [string, NonNullable<FakeGithubOptions['answer']>][] = [
    [
      'an HTTP error body',
      () => ({ status: 401, body: JSON.stringify({ message: githubText }) }),
    ],
    ['a redirect link', () => ({ status: 302, headers: { location: link } })],
    [
      'a body that is not JSON',
      () => ({ body: `not json ${githubText} ${link}` }),
    ],
    [
      'a network error that quotes the token and the URL, with a cause',
      (r) => ({
        fail: new TypeError(
          `fetch failed for ${r.url} with ${r.headers['authorization'] ?? ''}`,
          { cause: new Error(`ECONNREFUSED ${r.url} ${githubText}`) },
        ),
      }),
    ],
    [
      'a body that breaks while it is read',
      () => ({ body: githubText.repeat(3), stopHalfway: 'error' }),
    ],
  ];

  it.each(cases)('holds nothing from %s', async (_name, answer) => {
    const { client } = setup({ answer });

    const caught = await failureOf(client.get(['repos', 'acme', 'widgets']));

    expectNothingLeaks(caught);
  });

  it.each([
    ['a request that fails', () => ({ fail: new TypeError('fetch failed') })],
    [
      'a body that breaks while it is read',
      () => ({ body: githubText, stopHalfway: 'error' as const }),
    ],
  ])('names %s a network failure', async (_name, answer) => {
    const { client } = setup({ answer });

    const error = await failureOf(client.get(['repos', 'acme', 'widgets']));

    expect(error.failure).toBe('network');
  });

  it('keeps only the status number of an HTTP error', async () => {
    const { client } = setup({
      answer: () => ({ status: 403, body: githubText }),
    });

    const error = await failureOf(client.get(['repos', 'acme', 'widgets']));

    expect(error.failure).toBe('status');
    expect(error.status).toBe(403);
  });

  it('refuses a token that cannot be a header value, without repeating it', () => {
    const bad = `${token}\r\nX-Evil: 1`;

    let message = '';
    try {
      createGithubClient({ token: bad });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).not.toBe('');
    expect(message).not.toContain(token);
    expect(() => createGithubClient({ token: '' })).toThrow();
  });
});

describe('the time limit of 10 seconds', () => {
  // Fake timers let the 10 seconds pass at once, and the count after each test proves that
  // no timer is left open.
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  /** Starts a call and keeps its outcome, so a test can look at it at any moment. */
  function start(promise: Promise<unknown>): {
    outcome: unknown;
    settled: boolean;
  } {
    const call = { outcome: undefined as unknown, settled: false };
    promise.then(
      (value) => {
        call.outcome = value;
        call.settled = true;
      },
      (error: unknown) => {
        call.outcome = error;
        call.settled = true;
      },
    );
    return call;
  }

  async function expectTimeoutAtTenSeconds(
    call: { outcome: unknown; settled: boolean },
    alreadyWaited = 0,
  ) {
    await vi.advanceTimersByTimeAsync(10_000 - 1 - alreadyWaited);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(call.outcome).toBeInstanceOf(GithubRequestError);
    expect((call.outcome as GithubRequestError).failure).toBe('timeout');
    expectNothingLeaks(call.outcome as GithubRequestError);
  }

  const get = (client: ReturnType<typeof setup>['client']) =>
    start(client.get(['repos', 'acme', 'widgets']));

  it('stops a late answer at 10 seconds, not before', async () => {
    const { client } = setup({
      answer: () => ({ delayMs: 60_000, body: githubText }),
    });

    await expectTimeoutAtTenSeconds(get(client));
  });

  it('also covers the body: an answer that stops halfway times out', async () => {
    const { client } = setup({
      answer: () => ({ body: githubText.repeat(3), stopHalfway: 'quiet' }),
    });

    await expectTimeoutAtTenSeconds(get(client));
  });

  it('counts the headers and the body together', async () => {
    const { client } = setup({
      answer: () => ({
        delayMs: 6_000,
        body: githubText.repeat(3),
        stopHalfway: 'quiet',
      }),
    });
    const call = get(client);

    await vi.advanceTimersByTimeAsync(6_000);

    await expectTimeoutAtTenSeconds(call, 6_000);
  });

  it.each([
    ['a redirect', 302],
    ['an error answer', 500],
  ])(
    'stops waiting even when closing the body of %s never ends',
    async (_name, status) => {
      const { client } = setup({
        answer: () => ({
          status,
          headers: { location: link },
          body: githubText.repeat(3),
          stopHalfway: 'quiet',
        }),
      });

      await expectTimeoutAtTenSeconds(get(client));
    },
  );

  it('stops waiting even when fetch ignores the abort signal', async () => {
    const client = createGithubClient({
      token,
      fetch: () => new Promise<Response>(() => undefined),
    });

    await expectTimeoutAtTenSeconds(get(client));
  });

  it('aborts the request it gave up on', async () => {
    let signal: AbortSignal | null | undefined;
    const client = createGithubClient({
      token,
      fetch: (_input, init) => {
        signal = init?.signal;
        return new Promise<Response>(() => undefined);
      },
    });
    const call = get(client);

    await expectTimeoutAtTenSeconds(call);

    expect(signal?.aborted).toBe(true);
  });

  it('leaves no timer after an answer or an error', async () => {
    const { client } = setup();
    await client.get(['repos', 'acme', 'widgets']);
    await expect(client.get(['repos', 'acme', 'other'])).rejects.toBeInstanceOf(
      GithubRequestError,
    );

    expect(vi.getTimerCount()).toBe(0);
  });
});
