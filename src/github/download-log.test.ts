import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createFakeGithub,
  piecesBody,
  type FakeAnswer,
  type PiecesLog,
  type RecordedRequest,
} from '../../tests/support/fake-github.ts';
import { MAX_LOG_BYTES } from '../input/read-log.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import {
  createGithubClient,
  GithubRequestError,
  type GithubFailure,
} from './client.ts';
import { createRequestLimit, monotonicClock } from './request-limit.ts';

const token = fakeSecrets.githubToken();

const LOGS_URL =
  'https://api.github.com/repos/acme/widgets/actions/jobs/42/logs';
// Easy to search for: it must be in no error.
const LINK = 'https://storage.example.test/logs/42?sig=secret-download-link';
// Not valid UTF-8, and it holds every byte value.
const RAW_LOG = Uint8Array.from({ length: 256 }, (_v, i) => 255 - i);

// One piece of 1 MB, reused for every big log: the tests stay light and fast.
const MB = 1024 * 1024;
const PIECE = new Uint8Array(MB).fill(7);
const newLog = (): PiecesLog => ({
  pulls: 0,
  cancelled: false,
  aborted: false,
});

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
    requestLimit: createRequestLimit(monotonicNow ?? monotonicClock),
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
    const client = createGithubClient({
      token,
      fetch: github.fetch,
      requestLimit: createRequestLimit(monotonicClock),
    });

    const error = await client
      .get(['repos', 'acme', 'widgets'])
      .catch((caught: unknown) => caught as GithubRequestError);

    expect((error as GithubRequestError).failure).toBe('status');
    expect((error as GithubRequestError).message).not.toContain('expired');
  });

  it('still refuses a 302 for get and checkToken', async () => {
    const github = createFakeGithub({ answer: () => redirectTo(LINK) });
    const client = createGithubClient({
      token,
      fetch: github.fetch,
      requestLimit: createRequestLimit(monotonicClock),
    });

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
    ['first', 1, 'network'],
    ['second', 2, 'log-download'],
  ] as const)(
    'hides the link and the token when fetch fails in the %s request',
    async (which, requests, failure) => {
      const quoting = new TypeError('fetch failed', {
        cause: new Error(`${LINK} ${token}`),
      });

      const error = await expectFailure(
        { [which]: { fail: quoting } },
        failure,
        requests,
      );

      expect(error.status).toBeUndefined();
    },
  );

  it('tells the user to check the network when the log storage cannot be reached', async () => {
    const error = await expectFailure(
      { second: { fail: new TypeError('fetch failed') } },
      'log-download',
      2,
    );

    expect(error.message).toContain('network');
    expect(error.message).not.toContain('seconds');
  });

  it('hides the link when the body breaks in the middle', async () => {
    await expectFailure(
      {
        second: {
          stream: piecesBody((i) => (i < 2 ? PIECE : undefined), {
            after: 'error',
          }),
        },
      },
      'log-download',
      2,
    );
  });

  it('joins the pieces in order, and an empty log is an empty result', async () => {
    const parts = [
      Uint8Array.of(1, 2),
      Uint8Array.of(3),
      Uint8Array.of(4, 5, 6),
    ];
    const { client } = setup({
      second: { stream: piecesBody((i) => parts[i]) },
    });
    expect(Array.from(await download(client))).toEqual([1, 2, 3, 4, 5, 6]);

    const empty = setup({ second: { bytes: new Uint8Array(0) } });
    expect(await download(empty.client)).toHaveLength(0);
  });

  it('grows its buffer more than once for uneven pieces, and keeps no spare bytes', async () => {
    // The first piece fills the buffer exactly, so the byte after it must make it grow.
    const sizes = [MB, 1, 700_000, 1_500_000, 3, 5_000_000, 100, 0, 2_000_001];
    const parts = sizes.map((size, i) => new Uint8Array(size).fill(i + 1));
    const { client } = setup({
      second: { stream: piecesBody((i) => parts[i]) },
    });

    const log = await download(client);

    expect(Buffer.from(log).equals(Buffer.concat(parts))).toBe(true);
    expect(log.buffer.byteLength).toBe(log.length);
  });

  it('accepts a log of exactly 50 MB', async () => {
    expect(MAX_LOG_BYTES).toBe(50 * MB);
    const { client } = setup({
      second: { stream: piecesBody((i) => (i < 50 ? PIECE : undefined)) },
    });

    const log = await download(client);

    expect(log).toHaveLength(MAX_LOG_BYTES);
    expect(log.buffer.byteLength).toBe(MAX_LOG_BYTES);
    expect([log[0], log[MAX_LOG_BYTES - 1]]).toEqual([7, 7]);
  });

  it('refuses a log of one byte more, and closes the connection', async () => {
    const log = newLog();
    const last = Uint8Array.of(7);
    await expectFailure(
      {
        second: {
          stream: piecesBody(
            (i) => (i < 50 ? PIECE : i === 50 ? last : undefined),
            { log },
          ),
        },
      },
      'log-too-large',
      2,
    );

    expect(log).toMatchObject({ cancelled: true, aborted: true });
  });

  it('stops reading an endless body soon after 50 MB', async () => {
    const log = newLog();

    const error = await expectFailure(
      { second: { stream: piecesBody(() => PIECE, { log }) } },
      'log-too-large',
      2,
    );

    expect(error.message).toContain('50 MB');
    expect(log.pulls).toBeLessThanOrEqual(52);
    expect(log).toMatchObject({ cancelled: true, aborted: true });
  });

  it('refuses a big log at once, even when its connection never closes', async () => {
    // Real timers: waiting for the close would end in the time limit after 60 seconds.
    await expectFailure(
      {
        second: {
          stream: piecesBody((i) => (i < 51 ? PIECE : undefined), {
            after: 'quiet',
          }),
        },
      },
      'log-too-large',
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
        requestLimit: createRequestLimit(monotonicClock),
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

  async function expectTimeout(
    scenario: Scenario,
    seconds: number,
    failure: GithubFailure,
  ) {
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
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBeInstanceOf(GithubRequestError);
    expect((outcome as GithubRequestError).failure).toBe(failure);
    expectNothingLeaks(outcome as GithubRequestError);
  }

  const late = { delayMs: 600_000 };

  it('stops a late first answer at 10 seconds', async () => {
    await expectTimeout(
      { first: { ...redirectTo(LINK), ...late } },
      10,
      'timeout',
    );
  });

  it('stops a first body that never closes at 10 seconds', async () => {
    await expectTimeout(
      { first: { ...redirectTo(LINK), body: 'text', stopHalfway: 'quiet' } },
      10,
      'timeout',
    );
  });

  it('stops a late second answer at 60 seconds, and says so', async () => {
    await expectTimeout(
      { second: { bytes: RAW_LOG, ...late } },
      60,
      'log-timeout',
    );
  });

  it('stops a second body that stops halfway at 60 seconds', async () => {
    await expectTimeout(
      { second: { body: 'half of a log', stopHalfway: 'quiet' } },
      60,
      'log-timeout',
    );
  });

  it('stops a body that arrives slowly at 60 seconds, not between two pieces', async () => {
    await expectTimeout(
      {
        second: {
          stream: piecesBody(() => Uint8Array.of(1), { delayMs: 5_000 }),
        },
      },
      60,
      'log-timeout',
    );
  });

  it('gives the second request its own 60 seconds', async () => {
    const { client } = setup({
      first: { ...redirectTo(LINK), delayMs: 6_000 },
      second: { bytes: RAW_LOG, delayMs: 50_000 },
    });
    const call = download(client);

    await vi.advanceTimersByTimeAsync(56_000);

    expect(Array.from(await call)).toEqual(Array.from(RAW_LOG));
  });
});
