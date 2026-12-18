import { describe, expect, it } from 'vitest';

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

describe('redirects', () => {
  it('does not follow one, and sends nothing to the other host', async () => {
    const link = 'https://logs.example.net/secret-download-link';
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
  const githubText = 'Bad credentials: GitHub says secret-words-from-github';
  const link = 'https://logs.example.net/secret-download-link';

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
  ];

  it.each(cases)('holds nothing from %s', async (_name, answer) => {
    const { client } = setup({ answer });

    const caught = await failureOf(client.get(['repos', 'acme', 'widgets']));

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
