// The only file that holds the GitHub token and the only one that calls `fetch` itself
// (`eslint.config.js` keeps `fetch` and Node's network modules out of the rest of `src/`).
// Every limit here is a security rule of spec 002, not a convenience. A request to the API ends
// in at most 10 seconds, and the download of a log in 60 seconds and 50 MB. A timer starts
// before the connection opens and stops after the body.
// The token goes to `https://api.github.com` only. The second request of a log goes to another
// host, with no token and none of our headers.

import { MAX_LOG_BYTES } from '../input/read-log.ts';
import { scopesAreReadOnly } from './token-scopes.ts';
import { usableLogLink } from './log-link.ts';
import { REQUESTS_PER_MINUTE, type RequestLimit } from './request-limit.ts';

const API_ORIGIN = 'https://api.github.com';
const API_VERSION = '2026-03-10';
const TIMEOUT_MS = 10_000;
// The download of a log, headers and body together. It is not a limit between two pieces.
const LOG_TIMEOUT_MS = 60_000;

// Plain ASCII only. The pattern allows dots, so `.` and `..` are refused apart: a URL parser
// reads them as "stay" and "go up one folder".
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const QUERY_NAME = /^[a-z_]{1,30}$/;
const HEADER_VALUE = /^[\x21-\x7e]+$/;

// GitHub documents an hourly limit, so a longer time is not one we can explain. It is ignored,
// and the message says that we cannot tell when the limit ends.
const MAX_WAIT_SECONDS = 3600;
const DIGITS = /^\d{1,15}$/;

export type GithubFailure =
  | 'bad-path'
  | 'timeout'
  | 'redirect'
  | 'renamed'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'rate-limit'
  | 'request-limit'
  | 'unavailable'
  | 'status'
  | 'network'
  | 'invalid-answer'
  | 'unexpected-runs'
  | 'token-not-read-only'
  | 'log-expired'
  | 'bad-log-link'
  | 'log-download'
  | 'log-timeout'
  | 'log-too-large';

const MESSAGES: Record<
  Exclude<GithubFailure, 'rate-limit' | 'request-limit'>,
  string
> = {
  'bad-path':
    'The request is not a valid GitHub API read. Check the repository, job and branch.',
  timeout: 'GitHub did not answer within 10 seconds. Try again in a moment.',
  redirect:
    'GitHub answered with a redirect, which this server does not follow. Check the repository name.',
  renamed:
    'The repository was renamed or moved, and this server does not follow it. Update its name in TRIAGE_REPOSITORIES.',
  unauthorized:
    'GitHub refused the token: it is wrong, expired or revoked. Create a new token and set it in TRIAGE_GITHUB_TOKEN.',
  forbidden:
    'GitHub refused this request. It can be a temporary limit, so wait a few minutes and try again. If it happens again, check that the token in TRIAGE_GITHUB_TOKEN has read access to the repository and its Actions.',
  'not-found':
    'GitHub did not find it. The repository or job may not exist, or the token cannot see it: GitHub gives the same answer for a private repository. Check the job id, TRIAGE_REPOSITORIES and the access of the token.',
  unavailable: 'GitHub is not working right now. Try again in a few minutes.',
  status:
    'GitHub refused the request. Check the repository and the job, and try again later.',
  network: 'The request to GitHub failed. Check the network and try again.',
  'invalid-answer':
    'GitHub sent an answer that is not valid JSON. Try again later.',
  'unexpected-runs':
    'GitHub sent runs or jobs in a shape that this server cannot read. Try again later.',
  'token-not-read-only':
    'The token in TRIAGE_GITHUB_TOKEN has a permission that this server does not accept: it can write, or it is not on the read-only list. Create a fine-grained token with read access to Actions and Metadata only, and set it in TRIAGE_GITHUB_TOKEN.',
  'log-expired':
    'The log of this job expired: GitHub keeps logs for a limited time. Ask for a more recent job.',
  'bad-log-link':
    'GitHub did not give a usable link to the log. Ask again in a moment.',
  // The storage host is not the GitHub API: what it answers says nothing about the token, the
  // repository or GitHub's limits, so the message says none of that.
  'log-download':
    "The log could not be downloaded. Each try gets a new link, so ask again in a moment. If it happens again, open the job on GitHub. The network can also be blocking the storage of GitHub's logs.",
  'log-timeout':
    'The log did not arrive within 60 seconds. Try again in a moment. If it happens again, open the job on GitHub.',
  'log-too-large':
    'The log is over 50 MB, which is the limit. This server cannot read it: open the job on GitHub instead.',
};

function rateLimitMessage(retryAfterSeconds: number | undefined): string {
  if (retryAfterSeconds === undefined) {
    return 'The GitHub rate limit is reached, and we cannot tell when it ends. Wait a few minutes and try again.';
  }
  const unit = retryAfterSeconds === 1 ? 'second' : 'seconds';
  return `The GitHub rate limit is reached. Try again in ${String(retryAfterSeconds)} ${unit}.`;
}

// Our own limit, not GitHub's, so the message must not say that GitHub's limit is reached.
function requestLimitMessage(retryAfterSeconds: number): string {
  const unit = retryAfterSeconds === 1 ? 'second' : 'seconds';
  return `This server sends at most ${String(REQUESTS_PER_MINUTE)} requests a minute to GitHub, and that limit is reached. Try again in ${String(retryAfterSeconds)} ${unit}.`;
}

export interface GithubErrorDetails {
  /** The HTTP status number of a refused request. A number cannot carry text. */
  status?: number;
  /** Whole seconds that we computed, never GitHub's own text. */
  retryAfterSeconds?: number;
}

type RequestLimitDetails = GithubErrorDetails & { retryAfterSeconds: number };

/**
 * Every message is written here, so none holds the token, a URL or GitHub's text, and the
 * original error is never attached as `cause`: it can quote all three.
 */
export class GithubRequestError extends Error {
  readonly failure: GithubFailure;
  readonly status: number | undefined;
  /**
   * For `rate-limit`, only when a header gave a usable time. For `request-limit`, always: we
   * compute it.
   */
  readonly retryAfterSeconds: number | undefined;

  // A `request-limit` always comes with its time, so its message can never lack one.
  constructor(failure: 'request-limit', details: RequestLimitDetails);
  constructor(
    failure: Exclude<GithubFailure, 'request-limit'>,
    details?: GithubErrorDetails,
  );
  constructor(failure: GithubFailure, details: GithubErrorDetails = {}) {
    super(
      failure === 'rate-limit'
        ? rateLimitMessage(details.retryAfterSeconds)
        : failure === 'request-limit'
          ? requestLimitMessage(details.retryAfterSeconds ?? 0)
          : MESSAGES[failure],
    );
    this.name = 'GithubRequestError';
    this.failure = failure;
    this.status = details.status;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

/** A whole number of seconds from 1 to an hour, or nothing for any other value. */
function usableWait(seconds: number): number | undefined {
  return seconds >= 1 && seconds <= MAX_WAIT_SECONDS ? seconds : undefined;
}

function secondsToWait(headers: Headers, nowMs: number): number | undefined {
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null && DIGITS.test(retryAfter)) {
    const wait = usableWait(Number(retryAfter));
    if (wait !== undefined) return wait;
  }
  // The reset time counts only when GitHub says that nothing is left.
  const reset = headers.get('x-ratelimit-reset');
  if (
    headers.get('x-ratelimit-remaining') === '0' &&
    reset !== null &&
    DIGITS.test(reset)
  ) {
    return usableWait(Math.ceil((Number(reset) * 1000 - nowMs) / 1000));
  }
  return undefined;
}

/** A 403 is a rate limit only when a header says so. Otherwise it is a refusal. */
function isRateLimit(response: Response): boolean {
  return (
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.has('retry-after') ||
        response.headers.get('x-ratelimit-remaining') === '0'))
  );
}

function failureForStatus(
  response: Response,
  nowMs: number,
): GithubRequestError {
  const { status } = response;
  if (isRateLimit(response)) {
    return new GithubRequestError('rate-limit', {
      status,
      retryAfterSeconds: secondsToWait(response.headers, nowMs),
    });
  }
  if (status === 401) return new GithubRequestError('unauthorized', { status });
  if (status === 403) return new GithubRequestError('forbidden', { status });
  if (status === 404) return new GithubRequestError('not-found', { status });
  if (status >= 500) return new GithubRequestError('unavailable', { status });
  return new GithubRequestError('status', { status });
}

export interface GithubClientOptions {
  token: string;
  /** Tests replace the network with a fake. The default is the global fetch. */
  fetch?: typeof fetch;
  /** The clock, in milliseconds since 1970. Tests set it, so a wait is the same every time. */
  now?: () => number;
  /**
   * Our own limit on requests (NFR-004). The session owns it and passes it in, so that every
   * client of a session counts on the same one.
   */
  requestLimit: RequestLimit;
}

/** A request that is not asked through `forCall` is a call of its own. */
export interface GithubClient {
  /**
   * The requests of one call that can send at most `mostRequests`. When our own limit refuses one,
   * the error gives the time until all of them have room, and the call sends nothing more: each
   * request after the error would make that time wrong (NFR-004).
   */
  forCall(mostRequests: number): GithubCall;
  /** A read request: `get(['repos', owner, name])` asks `GET /repos/{owner}/{name}`. */
  get(
    segments: readonly string[],
    query?: Record<string, string>,
  ): Promise<unknown>;
  /**
   * Asks GitHub for the token's scopes and refuses a token that can write or has a scope that
   * is not on our list, with the failure `token-not-read-only`. A request that fails is its own
   * error: it never accepts the token.
   */
  checkToken(): Promise<void>;
  /**
   * The bytes of a job's log. GitHub answers with a link to another host: the second request
   * goes there with no token and none of our headers, and follows no redirect. The caller
   * decodes.
   */
  downloadLog(
    repository: readonly [owner: string, name: string],
    jobId: number,
  ): Promise<Uint8Array>;
}

export type GithubCall = Pick<GithubClient, 'get' | 'downloadLog'>;

interface RequestLimits {
  ms: number;
  timeout: 'timeout' | 'log-timeout';
  broken: 'network' | 'log-download';
}

const API_LIMITS: RequestLimits = {
  ms: TIMEOUT_MS,
  timeout: 'timeout',
  broken: 'network',
};
// A connection to the storage host that fails says nothing about the GitHub API.
const LOG_LIMITS: RequestLimits = {
  ms: LOG_TIMEOUT_MS,
  timeout: 'log-timeout',
  broken: 'log-download',
};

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

function askApi(
  doFetch: typeof fetch,
  url: string,
  token: string,
  signal: AbortSignal,
): Promise<Response> {
  return doFetch(url, {
    method: 'GET',
    signal,
    // A redirect is an answer, not an instruction: the next host is never ours to trust.
    redirect: 'manual',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': 'multi-agent-incident-triage',
      'x-github-api-version': API_VERSION,
    },
  });
}

/** Closes the body, which is never read: it is GitHub's text. Then throws the right error. */
async function refuse(response: Response, now: () => number): Promise<never> {
  if (response.status >= 300 && response.status < 400) {
    await discard(response);
    // Only a 301 says that the repository moved. Another redirect says nothing about why.
    throw new GithubRequestError(
      response.status === 301 ? 'renamed' : 'redirect',
      { status: response.status },
    );
  }
  // The clock is read after the answer arrived.
  const error = failureForStatus(response, now());
  await discard(response);
  throw error;
}

/**
 * Asks, checks the status and reads the JSON. Any other error that escapes from here (a broken
 * connection, a body that fails while it is read) is turned into `network` by the caller.
 */
async function read(
  doFetch: typeof fetch,
  url: string,
  token: string,
  signal: AbortSignal,
  now: () => number,
): Promise<{ body: unknown; headers: Headers }> {
  const response = await askApi(doFetch, url, token, signal);
  if (response.status < 200 || response.status >= 300) {
    return await refuse(response, now);
  }

  const text = await response.text();
  try {
    return { body: JSON.parse(text) as unknown, headers: response.headers };
  } catch {
    throw new GithubRequestError('invalid-answer');
  }
}

/** The first request of a log: only a 302 is a link, and a 410 is a log that expired. */
async function askForLogLink(
  doFetch: typeof fetch,
  url: string,
  token: string,
  signal: AbortSignal,
  now: () => number,
): Promise<string> {
  const response = await askApi(doFetch, url, token, signal);
  const { status } = response;
  if (status === 302) {
    const link = usableLogLink(response.headers.get('location'));
    await discard(response);
    // The link is never in the error: it is a credential.
    if (link === undefined) throw new GithubRequestError('bad-log-link');
    return link;
  }
  if (status === 410) {
    await discard(response);
    throw new GithubRequestError('log-expired', { status });
  }
  if (status >= 200 && status < 300) {
    // A log that arrives here, with no link, is not what GitHub documents: take no risk.
    await discard(response);
    throw new GithubRequestError('bad-log-link', { status });
  }
  return await refuse(response, now);
}

/**
 * The second request. It is not a GitHub API request: no header from GitHub, and no token. Its
 * answers say nothing about the token or the repository, so every status that is not a 200 is
 * one `log-download` failure, and its headers are never read. The size is counted on the bytes
 * that the body gives, after `fetch` has decompressed them.
 */
async function fetchLog(
  doFetch: typeof fetch,
  link: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const response = await doFetch(link, {
    method: 'GET',
    signal,
    redirect: 'manual',
  });
  if (response.status !== 200) {
    const { status } = response;
    await discard(response);
    throw new GithubRequestError('log-download', { status });
  }
  if (response.body === null) return new Uint8Array(0);

  const reader: ReadableStreamDefaultReader<Uint8Array> =
    response.body.getReader();
  const log = createLogBuffer();
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    // Checked before the copy, so a piece that goes over the limit is never written.
    if (log.size + result.value.length > MAX_LOG_BYTES) {
      // Not awaited: closing a connection that went quiet can wait forever. The caller aborts
      // the request, and the rest of the log never arrives.
      reader.cancel().catch(() => undefined);
      throw new GithubRequestError('log-too-large');
    }
    log.add(result.value);
  }
  return log.bytes();
}

/**
 * Keeps the pieces of a log in one buffer that starts at 1 MB and doubles when it is full, never
 * past `MAX_LOG_BYTES`. A list of pieces would cost about 450 bytes for each one, however small,
 * and a slow server can send one byte at a time. The caller checks the size before `add`.
 */
function createLogBuffer(): {
  readonly size: number;
  add(piece: Uint8Array): void;
  bytes(): Uint8Array;
} {
  let buffer = new Uint8Array(1024 * 1024);
  let size = 0;
  return {
    get size() {
      return size;
    },
    add(piece) {
      if (size + piece.length > buffer.length) {
        const grown = new Uint8Array(
          Math.min(
            Math.max(buffer.length * 2, size + piece.length),
            MAX_LOG_BYTES,
          ),
        );
        grown.set(buffer.subarray(0, size));
        buffer = grown;
      }
      buffer.set(piece, size);
      size += piece.length;
    },
    // A copy, so that the result holds no spare bytes of the buffer.
    bytes: () => buffer.slice(0, size),
  };
}

export function createGithubClient(options: GithubClientOptions): GithubClient {
  const { token } = options;
  // A line break in the token would add a header. The message never repeats the token.
  if (!HEADER_VALUE.test(token)) {
    throw new Error(
      'The GitHub token is empty or has characters that a header cannot hold. Create it again.',
    );
  }

  const limit = options.requestLimit;

  /**
   * Counts each request of one call before anything is sent and with no await in between, so calls
   * that start together cannot pass the limit together. Nothing waits and nothing is retried.
   */
  function createCounter(mostRequests: number): () => void {
    let refusal: GithubRequestError | undefined;
    return () => {
      if (refusal) throw refusal;
      const wait = limit.take(mostRequests);
      if (wait === undefined) return;
      refusal = new GithubRequestError('request-limit', {
        retryAfterSeconds: wait,
      });
      throw refusal;
    };
  }

  /**
   * One request with its own time, for the headers and the body together. `timeout` is the
   * failure for the time, and `broken` the one for a connection that fails.
   */
  async function withinTimeout<T>(
    work: (signal: AbortSignal) => Promise<T>,
    { ms, timeout, broken }: RequestLimits = API_LIMITS,
  ): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    // It also rejects by itself, because a `fetch` that ignores the signal, or a body that
    // never closes, would keep us waiting.
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new GithubRequestError(timeout));
      }, ms);
    });

    try {
      return await Promise.race([work(controller.signal), expired]);
    } catch (error) {
      // Whatever went wrong, the connection must not stay open.
      controller.abort();
      if (error instanceof GithubRequestError) throw error;
      // The original error can quote the token and the URL, or the link of a log: say nothing
      // about it.
      throw new GithubRequestError(broken);
    } finally {
      clearTimeout(timer);
    }
  }

  // `get` and `checkToken` both go through here, so every protection covers both. A log goes
  // through the same limit and timer, in `downloadLog`.
  const transport = {
    async send(
      take: () => void,
      segments: readonly string[],
      query: Record<string, string>,
    ): Promise<{ body: unknown; headers: Headers }> {
      const url = buildUrl(segments, query);
      take();
      const doFetch = options.fetch ?? globalThis.fetch;
      const now = options.now ?? Date.now;
      return await withinTimeout((signal) =>
        read(doFetch, url, token, signal, now),
      );
    },
  };

  const createCall = (take: () => void): Omit<GithubClient, 'forCall'> => ({
    async get(segments, query = {}) {
      return (await transport.send(take, segments, query)).body;
    },
    async checkToken() {
      // `/rate_limit` doesn't count against GitHub's primary limit and holds no personal data,
      // unlike `/user`.
      const { headers } = await transport.send(take, ['rate_limit'], {});
      if (!scopesAreReadOnly(headers.get('x-oauth-scopes'))) {
        throw new GithubRequestError('token-not-read-only');
      }
    },
    async downloadLog([owner, name], jobId) {
      if (!Number.isSafeInteger(jobId) || jobId < 1) {
        throw new GithubRequestError('bad-path');
      }
      const url = buildUrl(
        ['repos', owner, name, 'actions', 'jobs', String(jobId), 'logs'],
        {},
      );
      // Only this request counts: NFR-004 protects GitHub's own limit, and the second request
      // goes to a storage host.
      take();
      const doFetch = options.fetch ?? globalThis.fetch;
      const now = options.now ?? Date.now;
      const link = await withinTimeout((signal) =>
        askForLogLink(doFetch, url, token, signal, now),
      );
      return await withinTimeout(
        (signal) => fetchLog(doFetch, link, signal),
        LOG_LIMITS,
      );
    },
  });

  return {
    ...createCall(() => {
      createCounter(1)();
    }),
    forCall: (mostRequests) => createCall(createCounter(mostRequests)),
  };
}
