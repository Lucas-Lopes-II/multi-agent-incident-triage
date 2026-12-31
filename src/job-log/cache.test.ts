import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';

import { GithubRequestError } from '../github/client.ts';
import { redactLog, type RedactedLog } from '../redaction/redact.ts';
import { createLogCache, DEFAULT_CACHE_BYTES } from './cache.ts';
import { JobLogError } from './load.ts';

/** A loader that counts its calls and makes a log of `size` characters per job. */
function setup(maxBytes: number, size = 10) {
  const calls: string[] = [];
  const cache = createLogCache({
    maxBytes,
    load(repository, jobId): Promise<RedactedLog> {
      calls.push(`${repository}#${String(jobId)}`);
      return Promise.resolve(redactLog('x'.repeat(size)));
    },
  });
  return { cache, calls };
}

/** A cache whose every load fails with `error`. `thrown` gives what a call for a job throws. */
function failing(error: Error) {
  const calls: number[] = [];
  const cache = createLogCache({
    load(_, jobId) {
      calls.push(jobId);
      return Promise.reject(error);
    },
  });
  const thrown = (jobId: number) =>
    cache.get('acme/widgets', jobId).catch((caught: unknown) => caught);
  return { cache, calls, thrown };
}

describe('createLogCache', () => {
  it('keeps at most 100 MB when no limit is given', async () => {
    const MB = 1024 * 1024;
    // One object serves both ids, so the test builds 51 MB of text only once.
    const big = redactLog('x'.repeat(51 * MB));
    const cache = createLogCache({ load: () => Promise.resolve(big) });
    await cache.get('acme/widgets', 1);
    await cache.get('acme/widgets', 2);
    expect(cache.size()).toBe(51 * MB);
    expect(DEFAULT_CACHE_BYTES).toBe(100 * MB);
  }, 60_000);

  it('loads a log once and reuses it', async () => {
    const { cache, calls } = setup(100);
    const first = await cache.get('acme/widgets', 1);
    const second = await cache.get('acme/widgets', 1);
    expect(second).toBe(first);
    expect(calls).toEqual(['acme/widgets#1']);
  });

  it('keeps one log per repository and job id', async () => {
    const { cache, calls } = setup(100);
    await cache.get('acme/widgets', 1);
    await cache.get('acme/gadgets', 1);
    await cache.get('acme/widgets', 2);
    expect(calls).toHaveLength(3);
  });

  it('treats the spelling of the repository as one key', async () => {
    const { cache, calls } = setup(100);
    await cache.get('Acme/Widgets', 1);
    await cache.get('acme/widgets', 1);
    expect(calls).toHaveLength(1);
  });

  it('shares one download between calls that overlap', async () => {
    const { cache, calls } = setup(100);
    const [a, b] = await Promise.all([
      cache.get('acme/widgets', 1),
      cache.get('acme/widgets', 1),
    ]);
    expect(b).toBe(a);
    expect(calls).toHaveLength(1);
  });

  it('does not keep a failure, and the next call tries again', async () => {
    let attempts = 0;
    const cache = createLogCache({
      maxBytes: 100,
      load() {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new Error('boom'))
          : Promise.resolve(redactLog('ok'));
      },
    });
    const together = await Promise.allSettled([
      cache.get('acme/widgets', 1),
      cache.get('acme/widgets', 1),
    ]);
    expect(together.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(attempts).toBe(1);
    expect((await cache.get('acme/widgets', 1)).text).toBe('ok');
    expect(attempts).toBe(2);
  });

  it.each(['log-too-large', 'redaction-failed'] as const)(
    'FR-012: gives %s again without another load, and keeps no text of the log',
    async (failure) => {
      const { cache, calls, thrown } = failing(
        Object.assign(new JobLogError(failure), { cause: 'text of the log' }),
      );
      await thrown(1);

      const second = await thrown(1);

      expect(calls).toHaveLength(1);
      expect(second).toMatchObject({ failure });
      expect(inspect(second)).not.toContain('text of the log');
      expect(cache.size()).toBe(0);
      // The answer is for this job only.
      await thrown(2);
      expect(calls).toHaveLength(2);
    },
  );

  it('FR-012, FR-008: keeps a refused log when other logs are dropped, and only for its repository', async () => {
    const calls: string[] = [];
    const cache = createLogCache({
      maxBytes: 25, // room for two logs of 10 bytes
      load(repository, jobId) {
        calls.push(`${repository}#${String(jobId)}`);
        return jobId === 1
          ? Promise.reject(new JobLogError('redaction-failed'))
          : Promise.resolve(redactLog('x'.repeat(10)));
      },
    });
    const refused = () => cache.get('acme/widgets', 1).catch(() => 'refused');
    await refused();
    for (const id of [2, 3, 4]) await cache.get('acme/widgets', id);
    calls.length = 0;

    expect(await refused()).toBe('refused');
    expect(calls).toEqual([]);
    await cache.get('acme/toolkit', 1).catch(() => undefined);
    expect(calls).toEqual(['acme/toolkit#1']);
  });

  // The first one is GitHub's log over 50 MB, with the same code as a log that redaction refuses.
  it.each([
    new GithubRequestError('log-too-large'),
    new GithubRequestError('timeout'),
    new JobLogError('job-running'),
    new JobLogError('log-empty'),
    new JobLogError('log-not-text'),
  ])(
    'FR-012: loads again after a failure before redaction: %s',
    async (error) => {
      const { calls, thrown } = failing(error);

      expect(await thrown(1)).toBe(error);
      expect(await thrown(1)).toBe(error);
      expect(calls).toHaveLength(2);
    },
  );

  it('drops the least recently used log first', async () => {
    const { cache, calls } = setup(25); // room for two logs of 10 bytes
    await cache.get('acme/widgets', 1);
    await cache.get('acme/widgets', 2);
    await cache.get('acme/widgets', 1); // 1 is now more recent than 2
    await cache.get('acme/widgets', 3); // drops 2
    calls.length = 0;
    await cache.get('acme/widgets', 1);
    await cache.get('acme/widgets', 3);
    expect(calls).toEqual([]);
    await cache.get('acme/widgets', 2);
    expect(calls).toEqual(['acme/widgets#2']);
  });

  it('never holds more than the limit', async () => {
    const { cache } = setup(25);
    for (let id = 1; id <= 10; id += 1) await cache.get('acme/widgets', id);
    expect(cache.size()).toBeLessThanOrEqual(25);
    expect(cache.size()).toBe(20);
  });

  it('counts bytes, not characters', async () => {
    const cache = createLogCache({
      maxBytes: 100,
      load: () => Promise.resolve(redactLog('é'.repeat(10))),
    });
    await cache.get('acme/widgets', 1);
    expect(cache.size()).toBe(20);
  });

  it('keeps logs that add up to exactly the limit', async () => {
    const { cache, calls } = setup(20);
    await cache.get('acme/widgets', 1);
    await cache.get('acme/widgets', 2);
    expect(cache.size()).toBe(20);
    await cache.get('acme/widgets', 1);
    await cache.get('acme/widgets', 2);
    expect(calls).toHaveLength(2);
  });

  it('keeps a log that is exactly the limit', async () => {
    const { cache, calls } = setup(10);
    await cache.get('acme/widgets', 1);
    await cache.get('acme/widgets', 1);
    expect(cache.size()).toBe(10);
    expect(calls).toHaveLength(1);
  });

  it('answers a log bigger than the limit without keeping it', async () => {
    const { cache, calls } = setup(5, 10);
    expect((await cache.get('acme/widgets', 1)).text).toHaveLength(10);
    expect(cache.size()).toBe(0);
    await cache.get('acme/widgets', 1);
    expect(calls).toHaveLength(2);
  });

  it('does not drop other logs for one that does not fit', async () => {
    let size = 10;
    const cache = createLogCache({
      maxBytes: 25,
      load: () => Promise.resolve(redactLog('x'.repeat(size))),
    });
    await cache.get('acme/widgets', 1);
    size = 30;
    await cache.get('acme/widgets', 2);
    expect(cache.size()).toBe(10);
  });
});
