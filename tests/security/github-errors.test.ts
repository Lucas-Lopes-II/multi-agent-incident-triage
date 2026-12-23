import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  jobLogAnswer,
  type FakeAnswer,
  type RecordedRequest,
} from '../support/fake-github.ts';
import {
  callsOfEveryTool,
  closeAndCheckRequests,
  connectTools,
  errorOf,
  jobToolCalls,
} from './tool-server.ts';

afterEach(async () => {
  vi.useRealTimers();
  await closeAndCheckRequests();
});

/** What a server or a broken connection could say: the URL and the token of the request. */
const quote = (request: RecordedRequest) =>
  `${request.url} ${request.headers['authorization'] ?? ''}`;

const refusal =
  (status: number, headers: Record<string, string> = {}) =>
  (request: RecordedRequest): FakeAnswer => ({
    status,
    headers,
    body: JSON.stringify({ message: `Refused: ${quote(request)}` }),
  });

const resetIn10Minutes = String(Math.ceil(Date.now() / 1000) + 600);

// FR-010, GR-005: each answer of GitHub to every request, and the code that every tool gives.
// For `list_failed_runs`, a 404 is a missing repository, `not-found`.
const CASES: [string, (request: RecordedRequest) => FakeAnswer, string][] = [
  ['a bad token', refusal(401), 'unauthorized'],
  [
    'a rate limit with retry-after',
    refusal(429, { 'retry-after': '30' }),
    'rate-limit',
  ],
  [
    'a rate limit with its reset time',
    refusal(403, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetIn10Minutes,
    }),
    'rate-limit',
  ],
  ['a missing job', refusal(404), 'job-not-found'],
  ['a timeout', () => ({ delayMs: 60_000 }), 'timeout'],
  [
    'a connection that breaks and quotes the token and the URL',
    (request) => ({
      fail: new TypeError('fetch failed', { cause: new Error(quote(request)) }),
    }),
    'network',
  ],
  [
    'an answer that breaks halfway and quotes the token and the URL',
    () => ({ body: '{"jobs": []}', stopHalfway: 'error' }),
    'network',
  ],
];

/** The result and the records hold neither the token nor a URL of any request. */
function expectNoLeak(
  result: unknown,
  { token, records }: { token: string; records: string[] },
) {
  for (const text of [JSON.stringify(result), records.join('')]) {
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/https?:|api\.github\.com|storage\.example/);
  }
}

describe('security: errors from GitHub', () => {
  for (const [name, answer, code] of CASES) {
    it(`${name}: every tool says what went wrong, and shows neither the token nor a URL`, async () => {
      // GitHub's time limit is 10 seconds, and the test doesn't wait for it.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const server = await connectTools(answer);

      for (const call of callsOfEveryTool('acme/widgets')) {
        const pending = server.client.callTool(call);
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await pending;
        const error = errorOf(result);
        const missingRepository =
          call.name === 'list_failed_runs' && code === 'job-not-found';
        expect(error.code, call.name).toBe(
          missingRepository ? 'not-found' : code,
        );
        if (code === 'rate-limit')
          expect(error).toHaveProperty('retryAfterSeconds');
        expectNoLeak(result, server);
      }
      expect(server.requests.length).toBeGreaterThan(0);
    });
  }

  it('a log download that breaks and quotes its link shows neither the link nor the token', async () => {
    const log = jobLogAnswer('error: build failed');
    const server = await connectTools((request) => {
      const known = log(request);
      return request.url.startsWith('https://api.github.com/')
        ? known
        : { ...known, stopHalfway: 'error' };
    });

    for (const call of jobToolCalls('acme/widgets')) {
      const result = await server.client.callTool(call);
      expect(errorOf(result).code, call.name).toBe('log-download');
      expectNoLeak(result, server);
    }
  });
});
