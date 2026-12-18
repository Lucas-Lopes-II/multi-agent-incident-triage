// The only file that holds the GitHub token and the only one that may call the network
// (`eslint.config.js` keeps `fetch` and Node's network modules out of the rest of `src/`).
// Every limit here is a security rule of spec 002, not a convenience.

const API_ORIGIN = 'https://api.github.com';
const API_VERSION = '2026-03-10';

// Plain ASCII only. `.` and `..` are refused apart, because a URL parser also treats their
// encoded forms (`%2e%2e`) as "go up one folder".
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const QUERY_NAME = /^[a-z_]{1,30}$/;
const HEADER_VALUE = /^[\x21-\x7e]+$/;

export type GithubFailure =
  'bad-path' | 'redirect' | 'status' | 'network' | 'invalid-answer';

const MESSAGES: Record<GithubFailure, string> = {
  'bad-path':
    'The request is not a valid GitHub API read. Check the repository, job and branch.',
  redirect:
    'GitHub answered with a redirect, which this server does not follow.',
  status: 'GitHub refused the request.',
  network: 'The request to GitHub failed. Check the network and try again.',
  'invalid-answer': 'GitHub sent an answer that is not valid JSON.',
};

/**
 * Every message is written here, so none holds the token, a URL or GitHub's text, and the
 * original error is never attached as `cause`: it can quote all three.
 */
export class GithubRequestError extends Error {
  readonly failure: GithubFailure;
  /** The HTTP status number of a refused request. A number cannot carry text. */
  readonly status: number | undefined;

  constructor(failure: GithubFailure, status?: number) {
    super(MESSAGES[failure]);
    this.name = 'GithubRequestError';
    this.failure = failure;
    this.status = status;
  }
}

export interface GithubClientOptions {
  token: string;
  /** Tests replace the network with a fake. The default is the global fetch. */
  fetch?: typeof fetch;
}

export interface GithubClient {
  /** A read request: `get(['repos', owner, name])` asks `GET /repos/{owner}/{name}`. */
  get(
    segments: readonly string[],
    query?: Record<string, string>,
  ): Promise<unknown>;
}

function buildUrl(
  segments: readonly string[],
  query: Record<string, string>,
): string {
  const valid =
    segments.length > 0 &&
    segments.every(
      (segment) => SEGMENT.test(segment) && segment !== '.' && segment !== '..',
    ) &&
    Object.keys(query).every((name) => QUERY_NAME.test(name));
  if (!valid) throw new GithubRequestError('bad-path');

  const search = new URLSearchParams(query).toString();
  return `${API_ORIGIN}/${segments.join('/')}${search ? `?${search}` : ''}`;
}

/** Closes a body that nobody reads. A failure to close it changes nothing for the caller. */
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to do: the connection is dropped either way.
  }
}

export function createGithubClient(options: GithubClientOptions): GithubClient {
  const { token } = options;
  // A line break in the token would add a header. The message never repeats the token.
  if (!HEADER_VALUE.test(token)) {
    throw new Error(
      'The GitHub token is empty or has characters that a header cannot hold. Create it again.',
    );
  }

  return {
    async get(segments, query = {}) {
      const url = buildUrl(segments, query);
      const doFetch = options.fetch ?? globalThis.fetch;

      let response: Response;
      try {
        response = await doFetch(url, {
          method: 'GET',
          // A redirect is an answer, not an instruction: the next host is never ours to trust.
          redirect: 'manual',
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'user-agent': 'multi-agent-incident-triage',
            'x-github-api-version': API_VERSION,
          },
        });
      } catch {
        throw new GithubRequestError('network');
      }

      if (response.status >= 300 && response.status < 400) {
        await discard(response);
        throw new GithubRequestError('redirect');
      }
      if (response.status < 200 || response.status >= 300) {
        await discard(response);
        throw new GithubRequestError('status', response.status);
      }

      let text: string;
      try {
        text = await response.text();
      } catch {
        throw new GithubRequestError('network');
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new GithubRequestError('invalid-answer');
      }
    },
  };
}
