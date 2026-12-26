import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createFakeGithub,
  type FakeAnswer,
} from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { createGithubClient, GithubRequestError } from './client.ts';
import { createRequestLimit, monotonicClock } from './request-limit.ts';

const token = fakeSecrets.githubToken();

function setup(answer: FakeAnswer | ((index: number) => FakeAnswer)) {
  let index = 0;
  const github = createFakeGithub({
    answer: () => (typeof answer === 'function' ? answer(index++) : answer),
  });
  return {
    github,
    client: createGithubClient({
      token,
      fetch: github.fetch,
      requestLimit: createRequestLimit(monotonicClock),
    }),
  };
}

const withScopes = (scopes: string): FakeAnswer => ({
  headers: { 'x-oauth-scopes': scopes },
  body: '{"resources":{}}',
});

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

describe('checking the token', () => {
  it.each([
    ['no scopes shown', { body: '{}' }],
    ['an empty header', { headers: { 'x-oauth-scopes': '' }, body: '{}' }],
    ['read-only scopes', withScopes('read:org, read:user')],
  ])('accepts a token with %s', async (_name, answer) => {
    const { github, client } = setup(answer);

    await expect(client.checkToken()).resolves.toBeUndefined();

    expect(github.requests).toHaveLength(1);
    expect(github.requests[0]).toMatchObject({
      url: 'https://api.github.com/rate_limit',
      method: 'GET',
      hasBody: false,
    });
    expect(github.requests[0]?.headers['authorization']).toBe(
      `Bearer ${token}`,
    );
  });

  it.each([
    ['a write scope', 'repo'],
    ['a scope that we do not know', 'read:future_thing'],
    ['a write scope after a read-only one', 'read:org, repo, read:user'],
    ['a write scope before a read-only one', 'repo, read:org'],
  ])(
    'refuses a token with %s, and says only what to do',
    async (_n, scopes) => {
      const { client } = setup(withScopes(scopes));

      const error = await failureOf(client.checkToken());

      expect(error.failure).toBe('token-not-read-only');
      expect(error.message).toContain('TRIAGE_GITHUB_TOKEN');
      expect(error.message).toContain('fine-grained');
      expect(error.message).toContain('Actions and Metadata');
      for (const secret of [token, scopes, 'api.github.com', 'https://']) {
        expect(error.message).not.toContain(secret);
      }
    },
  );

  it.each([
    ['a refused token', { status: 401 }, 'unauthorized'],
    ['a refusal', { status: 403 }, 'forbidden'],
    ['a server error', { status: 502 }, 'unavailable'],
    [
      'a redirect',
      { status: 302, headers: { location: 'https://x.example' } },
      'redirect',
    ],
    ['a broken answer', { body: 'not json' }, 'invalid-answer'],
    ['a network failure', { fail: new Error('down') }, 'network'],
    [
      'a rate limit',
      { status: 429, headers: { 'retry-after': '30' } },
      'rate-limit',
    ],
  ] as [string, FakeAnswer, string][])(
    'never accepts the token after %s',
    async (_name, answer, failure) => {
      const { client } = setup(answer);

      const error = await failureOf(client.checkToken());

      expect(error.failure).toBe(failure);
    },
  );

  it('counts toward the 60 requests a minute', async () => {
    const { github, client } = setup({ body: '{}' });
    for (let i = 0; i < 60; i++) await client.get(['rate_limit']);

    const error = await failureOf(client.checkToken());

    expect(error.failure).toBe('request-limit');
    expect(github.requests).toHaveLength(60);
  });

  describe('with a slow GitHub', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('never accepts the token after 10 seconds', async () => {
      vi.useFakeTimers();
      const { client } = setup({ delayMs: 60_000, body: '{}' });

      const failure = failureOf(client.checkToken());
      await vi.advanceTimersByTimeAsync(10_000);

      expect((await failure).failure).toBe('timeout');
    });
  });
});
