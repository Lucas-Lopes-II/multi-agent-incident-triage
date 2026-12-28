import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { createGithubClient, GithubRequestError } from './client.ts';
import { createRequestLimit } from './request-limit.ts';

const MINUTE = 60_000;

describe('the request limit, as a sliding window', () => {
  function limitAt() {
    // Starts on a full minute, so a counter that restarts each minute would show.
    const clock = { ms: 17 * MINUTE };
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

  // More than 60 can never have room: the time until the minute is empty.
  it.each([
    [1, 1],
    [2, 2],
    [52, 52],
    [60, 60],
    [61, 60],
  ])(
    'for a call of at most %i requests, gives the time until %i may go',
    (most, room) => {
      const { clock, limit } = limitAt();
      // One request each second, so one leaves the minute each second.
      for (let i = 0; i < 60; i += 1) {
        limit.take();
        clock.ms += 1000;
      }
      clock.ms -= 500;

      expect(limit.take(most)).toBe(room);
      clock.ms += room * 1000;
      const accepted = takeMany(limit, 60).filter((r) => r === undefined);
      expect(accepted).toHaveLength(room);
    },
  );

  it('does not restart at a full minute: 60 at 0:59 and a request at 1:01 is refused', () => {
    const { clock, limit } = limitAt();
    clock.ms += 59_000;
    takeMany(limit, 60);

    clock.ms += 2000;

    expect(limit.take()).toBe(58);
  });

  it('waits for the oldest request, and a refusal is not counted', () => {
    const { clock, limit } = limitAt();
    for (let i = 0; i < 60; i += 1) {
      limit.take();
      clock.ms += 500;
    }

    // The oldest request is 30 s old. Counted refusals would fill the window with newer times.
    expect(takeMany(limit, 60)).toEqual(Array<number>(60).fill(30));

    clock.ms += 30_000;
    expect(limit.take()).toBeUndefined();
    expect(limit.take()).toBe(1);
  });

  it('forgets the requests that left the window', () => {
    const { clock, limit } = limitAt();
    takeMany(limit, 60);

    clock.ms += MINUTE;

    expect(takeMany(limit, 60).every((r) => r === undefined)).toBe(true);
    expect(limit.take()).toBe(60);
  });

  describe('with times that are not whole milliseconds', () => {
    function fullWindow() {
      const { clock, limit } = limitAt();
      clock.ms = 0.1;
      limit.take();
      clock.ms = 1;
      takeMany(limit, 59);
      return { clock, limit };
    }

    it('accepts a request when the oldest one is exactly 60 seconds old', () => {
      const { clock, limit } = fullWindow();

      clock.ms = 60_000.1;

      expect(limit.take()).toBeUndefined();
    });

    it('never says to wait 0 seconds, but 1 second for a tiny wait', () => {
      const { clock, limit } = fullWindow();

      clock.ms = 60_000.09;

      expect(limit.take()).toBe(1);
    });
  });

  it('keeps the limit when the clock goes back', () => {
    const { clock, limit } = limitAt();
    takeMany(limit, 60);

    clock.ms -= 3_600_000;

    expect(limit.take()).toBe(60);
    clock.ms += 3_600_000 + MINUTE;
    expect(limit.take()).toBeUndefined();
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
      requestLimit: createRequestLimit(() => clock.tick),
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
      requestLimit: createRequestLimit(() => 0),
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

  it('sends nothing more for a call that met the limit, and does not stop another call', async () => {
    const { clock, client, github, get } = setup();
    for (let i = 0; i < 60; i += 1) await get();
    const [refused, other] = [client.forCall(52), client.forCall(52)];
    const path = ['repos', 'acme', 'widgets'];
    const error = await failureOf(refused.get(path));

    // There is room again before another branch of the call asks.
    clock.tick += MINUTE;

    expect(await failureOf(refused.get(path))).toBe(error);
    const download = refused.downloadLog(['acme', 'widgets'], 1);
    expect(await failureOf(download)).toBe(error);
    expect(github.requests).toHaveLength(60);
    await other.get(path);
    expect(github.requests).toHaveLength(61);
  });

  it('is not moved by a jump of the computer clock, forward or back', async () => {
    const { clock, get } = setup();
    for (let i = 0; i < 60; i += 1) await get();

    clock.wall += 24 * 3_600_000;
    expect((await failureOf(get())).failure).toBe('request-limit');
    clock.wall -= 48 * 3_600_000;
    expect((await failureOf(get())).failure).toBe('request-limit');
  });
});
