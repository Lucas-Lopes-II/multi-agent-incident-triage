import { describe, expect, it, vi } from 'vitest';

import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { GithubRequestError } from '../github/client.ts';
import { createSession } from './session.ts';

const token = fakeSecrets.githubToken();
const JOB_URL = 'https://api.github.com/repos/acme/widgets/actions/jobs/42';

describe('createSession', () => {
  it('counts the requests of its client on the one counter that it holds', async () => {
    const github = createFakeGithub();
    const session = createSession({
      token,
      fetch: github.fetch,
      monotonicNow: () => 0,
    });

    for (let i = 0; i < 60; i += 1) {
      expect(session.requests.take()).toBeUndefined();
    }

    // The client shares the counter, so the 60 requests above leave it no room.
    const error: unknown = await session.github
      .get(['repos', 'acme', 'widgets'])
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GithubRequestError);
    expect((error as GithubRequestError).failure).toBe('request-limit');
    expect(github.requests).toHaveLength(0);
  });

  it('gives each session its own counter', async () => {
    const github = createFakeGithub();
    const first = createSession({
      token,
      fetch: github.fetch,
      monotonicNow: () => 0,
    });
    const second = createSession({
      token,
      fetch: github.fetch,
      monotonicNow: () => 0,
    });
    for (let i = 0; i < 60; i += 1) first.requests.take();

    await expect(
      second.github.get(['repos', 'acme', 'widgets']),
    ).resolves.toBeDefined();
  });

  it('counts on the clock that it is given', async () => {
    const github = createFakeGithub();
    const clock = { ms: 0 };
    const session = createSession({
      token,
      fetch: github.fetch,
      monotonicNow: () => clock.ms,
    });
    for (let i = 0; i < 60; i += 1) session.requests.take();

    clock.ms = 60_000;

    await expect(
      session.github.get(['repos', 'acme', 'widgets']),
    ).resolves.toBeDefined();
  });

  it('uses a clock that the computer clock cannot move when none is given', async () => {
    vi.useFakeTimers();
    try {
      const github = createFakeGithub();
      const { github: client } = createSession({
        token,
        fetch: github.fetch,
      });
      for (let i = 0; i < 60; i += 1)
        await client.get(['repos', 'acme', 'widgets']);

      vi.setSystemTime(Date.now() + 24 * 3_600_000);

      const error: unknown = await client
        .get(['repos', 'acme', 'widgets'])
        .catch((e: unknown) => e);
      expect((error as GithubRequestError).failure).toBe('request-limit');
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads a log once and keeps it for the rest of the session', async () => {
    const github = createFakeGithub({
      answer(request) {
        if (request.url === JOB_URL) {
          return {
            body: JSON.stringify({
              id: 42,
              url: JOB_URL,
              status: 'completed',
              conclusion: 'failure',
              name: 'build',
              steps: [],
            }),
          };
        }
        if (request.url === `${JOB_URL}/logs`) {
          return {
            status: 302,
            headers: { location: 'https://logs.example.com/a' },
          };
        }
        if (request.url === 'https://logs.example.com/a') {
          return { body: 'step one\nstep two\n' };
        }
        return undefined;
      },
    });
    const session = createSession({ token, fetch: github.fetch });

    const first = await session.logs.get('acme/widgets', 42);
    const sent = github.requests.length;
    const second = await session.logs.get('acme/widgets', 42);

    expect(second).toBe(first);
    expect(github.requests).toHaveLength(sent);
    expect(session.logs.size()).toBeGreaterThan(0);
  });
});
