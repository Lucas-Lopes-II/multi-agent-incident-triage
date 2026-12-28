import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFakeGithub,
  FAKE_REPOSITORY,
  type FakeGithubOptions,
} from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { createGithubClient, GithubRequestError } from './client.ts';
import { createRequestLimit, monotonicClock } from './request-limit.ts';

const token = fakeSecrets.githubToken();

// The clock is a plain number that a test sets, so no test waits or depends on the real time.
const NOW_MS = Date.parse('2026-12-18T12:00:00Z');
const NOW_SECONDS = NOW_MS / 1000;
const soon = String(NOW_SECONDS + 90);

function setup(options?: FakeGithubOptions) {
  const github = createFakeGithub(options);
  const client = createGithubClient({
    token,
    requestLimit: createRequestLimit(monotonicClock),
    fetch: github.fetch,
    now: () => NOW_MS,
  });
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
    [
      'failure',
      'message',
      'name',
      'retryAfterSeconds',
      'stack',
      'status',
    ].sort(),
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
    expect(Object.keys(client).sort()).toEqual([
      'checkToken',
      'downloadLog',
      'forCall',
      'get',
    ]);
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
      'a renamed repository, with its new address',
      () => ({ status: 301, headers: { location: link } }),
    ],
    [
      'a rate limit whose headers say text',
      () => ({
        status: 429,
        headers: { 'retry-after': githubText, 'x-ratelimit-reset': link },
        body: githubText,
      }),
    ],
    [
      'a rate limit with a usable time',
      () => ({
        status: 403,
        headers: { 'retry-after': '30' },
        body: githubText,
      }),
    ],
    ...[400, 401, 403, 404, 410, 422, 451, 500, 502, 503, 599].map(
      (status): [string, NonNullable<FakeGithubOptions['answer']>] => [
        `an HTTP ${String(status)} with text and a link in its body`,
        () => ({
          status,
          body: JSON.stringify({ message: githubText, url: link }),
        }),
      ],
    ),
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

    expect(error.failure).toBe('forbidden');
    expect(error.status).toBe(403);
  });

  it('refuses a token that cannot be a header value, without repeating it', () => {
    const bad = `${token}\r\nX-Evil: 1`;

    let message = '';
    try {
      createGithubClient({
        token: bad,
        requestLimit: createRequestLimit(monotonicClock),
      });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).not.toBe('');
    expect(message).not.toContain(token);
    expect(() =>
      createGithubClient({
        token: '',
        requestLimit: createRequestLimit(monotonicClock),
      }),
    ).toThrow();
  });
});

describe('what each status means', () => {
  const get = (client: ReturnType<typeof setup>['client']) =>
    failureOf(client.get(['repos', 'acme', 'widgets']));

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not-found'],
    [500, 'unavailable'],
    [502, 'unavailable'],
    [503, 'unavailable'],
    [504, 'unavailable'],
    [400, 'status'],
    [410, 'status'],
    [422, 'status'],
    [451, 'status'],
    [418, 'status'],
  ])('names a %i %s', async (status, failure) => {
    const { client } = setup({ answer: () => ({ status, body: githubText }) });

    const error = await get(client);

    expect(error.failure).toBe(failure);
    expect(error.status).toBe(status);
    expect(error.retryAfterSeconds).toBeUndefined();
    expectNothingLeaks(error);
  });

  it('names a 301 as a renamed repository and does not follow it', async () => {
    const { github, client } = setup({
      answer: () => ({ status: 301, headers: { location: link } }),
    });

    const error = await get(client);

    expect(error.failure).toBe('renamed');
    expect(error.status).toBe(301);
    expect(github.requests).toHaveLength(1);
  });

  it.each([302, 303, 307, 308, 304])(
    'keeps a %i as a plain redirect',
    async (status) => {
      const { client } = setup({
        answer: () => ({ status, headers: { location: link } }),
      });

      expect((await get(client)).failure).toBe('redirect');
    },
  );

  it('says that a 404 may also be a private repository the token cannot see', async () => {
    const { client } = setup();
    const error = await failureOf(client.get(['repos', 'acme', 'nothing']));

    expect(error.failure).toBe('not-found');
    expect(error.message).toMatch(/may not exist/i);
    expect(error.message).toMatch(/cannot see.*job id/i);
  });

  it('tells the user what to do in every message', async () => {
    const statuses = [301, 401, 403, 404, 429, 400, 500];
    for (const status of statuses) {
      const { client } = setup({ answer: () => ({ status }) });
      const error = await get(client);
      expect(error.message).toMatch(
        /\b(check|create|try|ask|wait|use|change|update|set)\b/i,
      );
    }
  });
});

describe('a rate limit', () => {
  const get = (client: ReturnType<typeof setup>['client']) =>
    failureOf(client.get(['repos', 'acme', 'widgets']));

  function limited(status: number, headers: Record<string, string>) {
    return setup({ answer: () => ({ status, headers, body: githubText }) });
  }

  it.each([403, 429])(
    'is told apart from a refusal with a %i',
    async (status) => {
      const { client } = limited(status, { 'retry-after': '30' });

      const error = await get(client);

      expect(error.failure).toBe('rate-limit');
      expect(error.status).toBe(status);
      expect(error.retryAfterSeconds).toBe(30);
      expect(error.message).toContain('30 seconds');
      expectNothingLeaks(error);
    },
  );

  it.each([403, 429])(
    'works out the wait from the reset time on a %i',
    async (status) => {
      const { client } = limited(status, {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(NOW_SECONDS + 90),
      });

      const error = await get(client);

      expect(error.failure).toBe('rate-limit');
      expect(error.retryAfterSeconds).toBe(90);
    },
  );

  it('prefers retry-after over the reset time', async () => {
    const { client } = limited(403, {
      'retry-after': '20',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(NOW_SECONDS + 900),
    });

    expect((await get(client)).retryAfterSeconds).toBe(20);
  });

  it('uses the reset time when retry-after is not usable', async () => {
    const { client } = limited(429, {
      'retry-after': 'soon',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(NOW_SECONDS + 45),
    });

    expect((await get(client)).retryAfterSeconds).toBe(45);
  });

  it('rounds the wait up to a whole second', async () => {
    const github = createFakeGithub({
      answer: () => ({
        status: 429,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(NOW_SECONDS + 10),
        },
      }),
    });
    const client = createGithubClient({
      token,
      requestLimit: createRequestLimit(monotonicClock),
      fetch: github.fetch,
      now: () => NOW_MS + 500,
    });

    const error = await failureOf(client.get(['repos', 'acme', 'widgets']));

    expect(error.retryAfterSeconds).toBe(10);
  });

  it.each(['4999', '4987'])(
    'is a plain refusal when a 403 has %s requests left',
    async (remaining) => {
      const { client } = limited(403, {
        'x-ratelimit-remaining': remaining,
        'x-ratelimit-reset': String(NOW_SECONDS + 90),
      });

      const error = await get(client);

      expect(error.failure).toBe('forbidden');
      expect(error.message).toMatch(/temporary limit.*wait a few minutes/i);
      expect(error.message).toMatch(/read access/i);
    },
  );

  it.each([
    [401, 'unauthorized'],
    [404, 'not-found'],
    [422, 'status'],
    [503, 'unavailable'],
  ])(
    'is not one on a %i, whatever the headers say',
    async (status, failure) => {
      const { client } = limited(status, {
        'retry-after': '30',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(NOW_SECONDS + 90),
      });

      const error = await get(client);

      expect(error.failure).toBe(failure);
      expect(error.retryAfterSeconds).toBeUndefined();
    },
  );

  it('reads the real clock when none is given', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const github = createFakeGithub({
        answer: () => ({
          status: 429,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(NOW_SECONDS + 75),
          },
        }),
      });
      const client = createGithubClient({
        token,
        fetch: github.fetch,
        requestLimit: createRequestLimit(monotonicClock),
      });

      const error = await failureOf(client.get(['repos', 'acme', 'widgets']));

      expect(error.retryAfterSeconds).toBe(75);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is a rate limit on a 403 that only has retry-after, even an unusable one', async () => {
    const { client } = limited(403, { 'retry-after': 'tomorrow' });

    const error = await get(client);

    expect(error.failure).toBe('rate-limit');
    expect(error.retryAfterSeconds).toBeUndefined();
  });

  const reset = (value: number | string) => ({
    'x-ratelimit-remaining': '0',
    'x-ratelimit-reset': String(value),
  });

  it.each([
    ['no header', {}],
    ['a 429 with only the remaining count', { 'x-ratelimit-remaining': '0' }],
    [
      'text instead of a number',
      { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' },
    ],
    ['a negative number', { 'retry-after': '-5' }],
    ['a decimal number', { 'retry-after': '1.5' }],
    ['a number with a sign', { 'retry-after': '+5' }],
    ['a number with text after it', { 'retry-after': '5 seconds' }],
    ['a number in exponent form', { 'retry-after': '1e3' }],
    ['an empty value', { 'retry-after': '' }],
    ['zero', { 'retry-after': '0' }],
    ['more than an hour', { 'retry-after': '3601' }],
    ['a huge number', { 'retry-after': '99999999999999999999' }],
    [
      'a reset time while requests are left',
      { ...reset(NOW_SECONDS + 90), 'x-ratelimit-remaining': '12' },
    ],
    ['a reset time in the past', reset(NOW_SECONDS - 10)],
    ['a reset time that is now', reset(NOW_SECONDS)],
    ['a reset time over an hour away', reset(NOW_SECONDS + 3601)],
    ['a reset time in milliseconds', reset(NOW_MS)],
    ['a reset time with a decimal point', reset(`${soon}.0`)],
    ['a reset time with a sign', reset(`+${soon}`)],
    ['a reset time that is text', reset('2026-12-18T12:05:00Z')],
  ])(
    'says it does not know the wait when it gets %s',
    async (_name, headers) => {
      const { client } = limited(429, headers);

      const error = await get(client);

      expect(error.failure).toBe('rate-limit');
      expect(error.retryAfterSeconds).toBeUndefined();
      expect(error.message).toMatch(/cannot tell when/i);
      expect(error.message).not.toMatch(/\d/);
      expectNothingLeaks(error);
    },
  );

  it('accepts the largest wait, one hour, and refuses one second more', async () => {
    const { client } = limited(429, { 'retry-after': '3600' });
    const { client: over } = limited(429, { 'retry-after': '3601' });

    expect((await get(client)).retryAfterSeconds).toBe(3600);
    expect((await get(over)).retryAfterSeconds).toBeUndefined();
  });

  it('does not trust a reset time that comes without remaining set to 0', async () => {
    const { client } = limited(429, {
      'x-ratelimit-reset': String(NOW_SECONDS + 90),
    });

    expect((await get(client)).retryAfterSeconds).toBeUndefined();
  });

  it('reads the clock at the moment of the answer', async () => {
    let now = NOW_MS;
    const github = createFakeGithub({
      answer: () => ({
        status: 429,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(NOW_SECONDS + 100),
        },
      }),
    });
    const client = createGithubClient({
      token,
      requestLimit: createRequestLimit(monotonicClock),
      fetch: github.fetch,
      now: () => now,
    });

    now += 40_000;
    const error = await failureOf(client.get(['repos', 'acme', 'widgets']));

    expect(error.retryAfterSeconds).toBe(60);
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
      requestLimit: createRequestLimit(monotonicClock),
      fetch: () => new Promise<Response>(() => undefined),
    });

    await expectTimeoutAtTenSeconds(get(client));
  });

  it('aborts the request it gave up on', async () => {
    let signal: AbortSignal | null | undefined;
    const client = createGithubClient({
      token,
      requestLimit: createRequestLimit(monotonicClock),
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
