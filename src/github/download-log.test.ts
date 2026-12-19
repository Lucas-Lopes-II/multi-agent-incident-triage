import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFakeGithub,
  type FakeAnswer,
  type RecordedRequest,
} from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import {
  createGithubClient,
  GithubRequestError,
  type GithubFailure,
} from './client.ts';

const token = fakeSecrets.githubToken();

const LOGS_URL =
  'https://api.github.com/repos/acme/widgets/actions/jobs/42/logs';
// Easy to search for: it must be in no error.
const LINK = 'https://storage.example.test/logs/42?sig=secret-download-link';
// Not valid UTF-8, and it holds every byte value.
const RAW_LOG = Uint8Array.from({ length: 256 }, (_v, i) => 255 - i);

const redirectTo = (location: string): FakeAnswer => ({
  status: 302,
  headers: { location },
});

interface Scenario {
  first?: FakeAnswer;
  second?: FakeAnswer;
  monotonicNow?: () => number;
}

function setup({ first, second, monotonicNow }: Scenario = {}) {
  const github = createFakeGithub({
    answer: (request: RecordedRequest) =>
      request.url === LOGS_URL
        ? (first ?? redirectTo(LINK))
        : request.url === LINK
          ? (second ?? { bytes: RAW_LOG })
          : undefined,
  });
  const client = createGithubClient({
    token,
    fetch: github.fetch,
    ...(monotonicNow ? { monotonicNow } : {}),
  });
  return { github, client };
}

const download = (client: ReturnType<typeof setup>['client']) =>
  client.downloadLog(['acme', 'widgets'], 42);

function expectNothingLeaks(caught: GithubRequestError): void {
  const everything = [
    caught.message,
    String(caught),
    caught.stack ?? '',
    JSON.stringify(caught, Object.getOwnPropertyNames(caught)),
  ].join('\n');
  for (const forbidden of [
    token,
    'secret-download-link',
    'storage.example.test',
    'api.github.com',
    'https://',
  ]) {
    expect(everything).not.toContain(forbidden);
  }
  expect(caught.cause).toBeUndefined();
}

/** Runs the download, checks the failure, the requests that went out and that nothing leaks. */
async function expectFailure(
  scenario: Scenario,
  failure: GithubFailure,
  requests: number,
): Promise<GithubRequestError> {
  const { github, client } = setup(scenario);
  const error = await download(client).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(GithubRequestError);
  const caught = error as GithubRequestError;
  expect(caught.failure).toBe(failure);
  expect(github.requests).toHaveLength(requests);
  expectNothingLeaks(caught);
  return caught;
}

describe('downloading a log', () => {
  it('returns the bytes unchanged, also when they are not valid text', async () => {
    const { client } = setup();

    const bytes = await download(client);

    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(bytes)).toEqual(Array.from(RAW_LOG));
  });

  it('sends exactly two requests, and the token only to api.github.com', async () => {
    const { github, client } = setup();

    await download(client);

    expect(github.requests.map((r) => [r.method, r.url])).toEqual([
      ['GET', LOGS_URL],
      ['GET', LINK],
    ]);
    const [api, storage] = github.requests;
    expect(api?.headers['authorization']).toBe(`Bearer ${token}`);
    expect(storage?.headers).toEqual({});
    expect(storage?.hasBody).toBe(false);
    expect(JSON.stringify(storage)).not.toContain(token);
  });

  it('does not follow a redirect from the second host', async () => {
    const other = 'https://storage.example.test/other?sig=secret-download-link';

    const error = await expectFailure(
      { second: redirectTo(other) },
      'log-download',
      2,
    );

    expect(error.message).not.toContain('repository name');
  });

  it.each([
    [
      'an http link',
      'http://storage.example.test/log?sig=secret-download-link',
    ],
    ['a relative link', '/logs/42?sig=secret-download-link'],
    ['a link with a user name', 'https://u@storage.example.test/log?sig=x'],
    ['an empty link', ''],
  ])('sends nothing to %s', async (_name, location) => {
    await expectFailure({ first: redirectTo(location) }, 'bad-log-link', 1);
  });

  it('sends nothing when there is no link, or when a 200 comes instead', async () => {
    await expectFailure({ first: { status: 302 } }, 'bad-log-link', 1);
    await expectFailure(
      {
        first: {
          body: 'secret-download-link',
          headers: { location: LINK },
        },
      },
      'bad-log-link',
      1,
    );
  });

  it.each([
    [301, 'renamed'],
    [303, 'redirect'],
    [307, 'redirect'],
    [308, 'redirect'],
    [404, 'not-found'],
    [410, 'log-expired'],
  ] as const)(
    'answers %i on the first request with %s',
    async (status, failure) => {
      const error = await expectFailure(
        { first: { status, headers: { location: LINK } } },
        failure,
        1,
      );

      expect(error.status).toBe(status);
      expect(error.message.includes('expired')).toBe(status === 410);
    },
  );

  it('does not call a 410 of another request an expired log', async () => {
    const github = createFakeGithub({ answer: () => ({ status: 410 }) });
    const client = createGithubClient({ token, fetch: github.fetch });

    const error = await client
      .get(['repos', 'acme', 'widgets'])
      .catch((caught: unknown) => caught as GithubRequestError);

    expect((error as GithubRequestError).failure).toBe('status');
    expect((error as GithubRequestError).message).not.toContain('expired');
  });

  it('still refuses a 302 for get and checkToken', async () => {
    const github = createFakeGithub({ answer: () => redirectTo(LINK) });
    const client = createGithubClient({ token, fetch: github.fetch });

    await expect(
      client.get(['repos', 'acme', 'widgets']),
    ).rejects.toMatchObject({ failure: 'redirect' });
    await expect(client.checkToken()).rejects.toMatchObject({
      failure: 'redirect',
    });
  });

  it.each([206, 401, 403, 404, 429, 500])(
    'treats %i of the second host as a failed download, whatever its headers say',
    async (status) => {
      const error = await expectFailure(
        {
          second: {
            status,
            // Headers that would mean something from GitHub, and mean nothing here.
            headers: {
              'retry-after': '30',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': '9999999999',
            },
            body: 'secret-download-link',
          },
        },
        'log-download',
        2,
      );

      expect(error.status).toBe(status);
      expect(error.retryAfterSeconds).toBeUndefined();
      expect(error.message).toContain('ask again');
      for (const wrong of ['token', 'TRIAGE_', 'repository', 'rate limit']) {
        expect(error.message).not.toContain(wrong);
      }
    },
  );

  it.each([
    ['first', 1],
    ['second', 2],
  ] as const)(
    'hides the link and the token when fetch fails in the %s request',
    async (which, requests) => {
      const quoting = new TypeError('fetch failed', {
        cause: new Error(`${LINK} ${token}`),
      });

      await expectFailure({ [which]: { fail: quoting } }, 'network', requests);
    },
  );

  it('hides the link when the body of the second host breaks', async () => {
    await expectFailure(
      { second: { body: 'secret-download-link', stopHalfway: 'error' } },
      'network',
      2,
    );
  });

  it('counts only the first request in the limit of 60 a minute', async () => {
    const { github, client } = setup({ monotonicNow: () => 0 });

    for (let i = 0; i < 60; i++) await download(client);

    await expect(download(client)).rejects.toMatchObject({
      failure: 'request-limit',
    });
    expect(github.requests).toHaveLength(120);
  });

  it.each([
    [
      'a 302 and a failed download',
      { status: 302, headers: { location: LINK } },
      ['first', 'second'],
    ],
    ['a 410', { status: 410 }, ['first']],
    ['an unexpected 200', { status: 200 }, ['first']],
  ] as const)(
    'closes the bodies that nobody reads after %s',
    async (_n, init, expected) => {
      const closed: string[] = [];
      const answer = (name: string, status: ResponseInit) =>
        new Response(
          new ReadableStream({
            cancel() {
              closed.push(name);
            },
          }),
          status,
        );
      const client = createGithubClient({
        token,
        fetch: (input) =>
          Promise.resolve(
            input === LOGS_URL
              ? answer('first', init)
              : answer('second', { status: 500 }),
          ),
      });

      await expect(download(client)).rejects.toBeInstanceOf(GithubRequestError);
      expect(closed).toEqual(expected);
    },
  );

  it.each([
    ['a job id of 0', ['acme', 'widgets'], 0],
    ['a negative job id', ['acme', 'widgets'], -1],
    ['a job id with decimals', ['acme', 'widgets'], 1.5],
    ['a job id that is not a number', ['acme', 'widgets'], Number.NaN],
    ['an unsafe job id', ['acme', 'widgets'], Number.MAX_SAFE_INTEGER + 1],
    ['a repository that goes up a folder', ['acme', '..'], 42],
  ] as const)(
    'refuses %s with a rejected promise, and sends nothing',
    async (_n, repository, id) => {
      const { github, client } = setup();

      const call = client.downloadLog(repository, id);

      await expect(call).rejects.toMatchObject({ failure: 'bad-path' });
      expect(github.requests).toHaveLength(0);
    },
  );
});

describe('the time limit of each request', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  async function expectTimeoutAtTenSeconds(scenario: Scenario) {
    const { client } = setup(scenario);
    let outcome: unknown;
    let settled = false;
    void download(client).then(
      (value) => {
        outcome = value;
        settled = true;
      },
      (error: unknown) => {
        outcome = error;
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(10_000 - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBeInstanceOf(GithubRequestError);
    expect((outcome as GithubRequestError).failure).toBe('timeout');
    expectNothingLeaks(outcome as GithubRequestError);
  }

  it('stops a late first answer at 10 seconds', async () => {
    await expectTimeoutAtTenSeconds({
      first: { ...redirectTo(LINK), delayMs: 60_000 },
    });
  });

  it('stops a first body that never closes', async () => {
    await expectTimeoutAtTenSeconds({
      first: { ...redirectTo(LINK), body: 'text', stopHalfway: 'quiet' },
    });
  });

  it('stops a late second answer at 10 seconds', async () => {
    await expectTimeoutAtTenSeconds({
      second: { bytes: RAW_LOG, delayMs: 60_000 },
    });
  });

  it('stops a second body that stops halfway', async () => {
    await expectTimeoutAtTenSeconds({
      second: { body: 'half of a log', stopHalfway: 'quiet' },
    });
  });

  it('gives the second request its own 10 seconds', async () => {
    const { client } = setup({
      first: { ...redirectTo(LINK), delayMs: 6_000 },
      second: { bytes: RAW_LOG, delayMs: 6_000 },
    });
    const call = download(client);

    await vi.advanceTimersByTimeAsync(12_000);

    expect(Array.from(await call)).toEqual(Array.from(RAW_LOG));
  });
});
