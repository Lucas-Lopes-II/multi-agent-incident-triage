import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { createGithubClient, GithubRequestError } from './client.ts';
import { createRequestLimit } from './request-limit.ts';

const MINUTE = 60_000;

describe('the request limit, as a sliding window', () => {
  function limitAt() {
    const clock = { ms: 1_000_000 };
    return { clock, limit: createRequestLimit(() => clock.ms) };
  }

  function takeMany(limit: ReturnType<typeof limitAt>['limit'], n: number) {
    return Array.from({ length: n }, () => limit.take());
  }

  it('lets the 60th request go and refuses the 61st, with the time to wait', () => {
    const { limit } = limitAt();

    expect(takeMany(limit, 60).every((r) => r === undefined)).toBe(true);

    expect(limit.take()).toBe(60);
  });

  it('accepts a request when the oldest one is exactly 60 seconds old, and not 1 ms before', () => {
    const { clock, limit } = limitAt();
    takeMany(limit, 60);

    clock.ms += MINUTE - 1;
    expect(limit.take()).toBe(1);

    clock.ms += 1;
    expect(limit.take()).toBeUndefined();
  });

  it('says a time at which a request is accepted', () => {
    const { clock, limit } = limitAt();
    takeMany(limit, 60);
    clock.ms += 20_500;
    const wait = limit.take();
    expect(wait).toBe(40);

    clock.ms += (wait ?? 0) * 1000;

    expect(limit.take()).toBeUndefined();
  });

  it('is not a counter that starts again at each full minute', () => {
    const { clock, limit } = limitAt();
    clock.ms += 59_000;
    takeMany(limit, 60);

    clock.ms += 2000;

    expect(limit.take()).toBe(58);
  });

  it('does not count a refused request, so it does not push the time away', () => {
    const { clock, limit } = limitAt();
    takeMany(limit, 60);
    clock.ms += 10_000;
    takeMany(limit, 5);

    clock.ms += 50_000;

    expect(limit.take()).toBeUndefined();
  });

  it('keeps the limit when the clock goes back', () => {
    const { clock, limit } = limitAt();
    takeMany(limit, 60);

    clock.ms -= 3_600_000;

    expect(limit.take()).toBe(60);
    clock.ms += 3_600_000 + MINUTE;
    expect(limit.take()).toBeUndefined();
  });

  it('keeps no more than 60 times, however long it runs', () => {
    const { clock, limit } = limitAt();
    for (let i = 0; i < 1000; i += 1) {
      clock.ms += 500;
      limit.take();
    }
    // 2 requests a second for a minute: 60 pass, so the next wait is for the oldest to leave.
    expect(limit.take()).toBeGreaterThan(0);
  });
});

describe('the GitHub client', () => {
  const token = fakeSecrets.githubToken();

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const github = createFakeGithub();
    const clock = { wall: Date.parse('2026-12-18T12:00:00Z'), tick: 5_000 };
    const client = createGithubClient({
      token,
      fetch: github.fetch,
      now: () => clock.wall,
      monotonicNow: () => clock.tick,
    });
    const get = () => client.get(['repos', 'acme', 'widgets']);
    return { github, clock, client, get };
  }

  async function failureOf(promise: Promise<unknown>) {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(GithubRequestError);
    return error as GithubRequestError;
  }

  it('sends 60 requests and refuses the 61st without sending it', async () => {
    const { github, get } = setup();
    for (let i = 0; i < 60; i += 1) await get();

    const error = await failureOf(get());

    expect(github.requests).toHaveLength(60);
    expect(error.failure).toBe('request-limit');
    expect(error.retryAfterSeconds).toBe(60);
    expect(error.status).toBeUndefined();
  });

  it('says that the limit is ours, never that GitHub refused', async () => {
    const { get } = setup();
    for (let i = 0; i < 60; i += 1) await get();

    const { message } = await failureOf(get());

    expect(message).toBe(
      'This server sends at most 60 requests a minute to GitHub, and that limit is reached. Try again in 60 seconds.',
    );
    expect(message).not.toContain('GitHub rate limit');
    expect(message).not.toContain(token);
  });

  it('accepts a request at the time the error gave', async () => {
    const { clock, github, get } = setup();
    for (let i = 0; i < 60; i += 1) await get();
    clock.tick += 15_200;
    const error = await failureOf(get());
    expect(error.retryAfterSeconds).toBe(45);

    clock.tick += 45_000 - 200;
    await get();

    expect(github.requests).toHaveLength(61);
  });

  it('counts a request that fails, and one that times out', async () => {
    vi.useFakeTimers();
    const github = createFakeGithub({
      answer: (request) =>
        request.url.endsWith('/slow')
          ? { delayMs: 60_000 }
          : request.url.endsWith('/missing')
            ? { status: 500 }
            : undefined,
    });
    const client = createGithubClient({
      token,
      fetch: github.fetch,
      monotonicNow: () => 0,
    });
    const attempts: Promise<unknown>[] = [];
    for (let i = 0; i < 30; i += 1) {
      attempts.push(client.get(['repos', 'acme', 'slow']).catch(() => 'out'));
    }
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all(attempts);
    for (let i = 0; i < 30; i += 1) {
      await client.get(['repos', 'acme', 'missing']).catch(() => 'out');
    }

    const error = await failureOf(client.get(['repos', 'acme', 'widgets']));

    expect(github.requests).toHaveLength(60);
    expect(error.failure).toBe('request-limit');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not count a request that is refused before it is sent', async () => {
    const { github, get, client } = setup();
    for (let i = 0; i < 100; i += 1) {
      await expect(client.get(['repos', '..', 'x'])).rejects.toMatchObject({
        failure: 'bad-path',
      });
    }

    for (let i = 0; i < 60; i += 1) await get();

    expect(github.requests).toHaveLength(60);
  });

  it('does not let calls that start together pass the limit together', async () => {
    const { github, get } = setup();

    const results = await Promise.allSettled(
      Array.from({ length: 100 }, () => get()),
    );

    expect(github.requests).toHaveLength(60);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(60);
    expect(
      results.filter(
        (r) =>
          r.status === 'rejected' &&
          (r.reason as GithubRequestError).failure === 'request-limit',
      ),
    ).toHaveLength(40);
  });

  it('is not moved by a jump of the computer clock, forward or back', async () => {
    const { clock, get } = setup();
    for (let i = 0; i < 60; i += 1) await get();

    clock.wall += 24 * 3_600_000;
    expect((await failureOf(get())).failure).toBe('request-limit');
    clock.wall -= 48 * 3_600_000;
    expect((await failureOf(get())).failure).toBe('request-limit');
  });

  it('uses a clock that the computer clock cannot move when none is given', async () => {
    vi.useFakeTimers();
    const github = createFakeGithub();
    const client = createGithubClient({ token, fetch: github.fetch });
    for (let i = 0; i < 60; i += 1)
      await client.get(['repos', 'acme', 'widgets']);

    vi.setSystemTime(Date.now() + 24 * 3_600_000);

    expect(
      (await failureOf(client.get(['repos', 'acme', 'widgets']))).failure,
    ).toBe('request-limit');
  });
});
