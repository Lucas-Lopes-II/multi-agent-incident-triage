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
} from './tool-server.ts';

afterEach(async () => {
  vi.useRealTimers();
  await closeAndCheckRequests();
});

const API_ORIGIN = 'https://api.github.com';

/** What a server or a broken connection could say: the URL and the token of the request. */
function quote(request: RecordedRequest): string {
  return `${request.url} ${request.headers['authorization'] ?? ''}`;
}

function onTheApi(
  answer: (request: RecordedRequest) => FakeAnswer,
): (request: RecordedRequest) => FakeAnswer | undefined {
  return (request) =>
    request.url.startsWith(API_ORIGIN) ? answer(request) : undefined;
}

const refusal = (status: number, headers: Record<string, string> = {}) =>
  onTheApi((request) => ({
    status,
    headers,
    body: JSON.stringify({ message: `Refused: ${quote(request)}` }),
  }));

// FR-010, GR-005: each answer of GitHub, and the code that every tool gives for it. A missing
// job is `job-not-found`, and a missing repository for `list_failed_runs` is `not-found`.
const CASES = [
  { name: 'a bad token', answer: refusal(401), code: 'unauthorized' },
  {
    name: 'a rate limit with retry-after',
    answer: refusal(429, { 'retry-after': '30' }),
    code: 'rate-limit',
  },
  {
    name: 'a rate limit with its reset time',
    answer: refusal(403, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 600),
    }),
    code: 'rate-limit',
  },
  { name: 'a missing job', answer: refusal(404), code: 'job-not-found' },
  {
    name: 'a connection that breaks and quotes the token and the URL',
    answer: onTheApi((request) => ({
      fail: new TypeError('fetch failed', { cause: new Error(quote(request)) }),
    })),
    code: 'network',
  },
  {
    name: 'an answer that breaks halfway and quotes the token and the URL',
    answer: onTheApi(() => ({ body: '{"jobs": []}', stopHalfway: 'error' })),
    code: 'network',
  },
];

/** The result and the records hold neither the token nor a URL of any request. */
function expectNoLeak(
  result: unknown,
  { token, records }: { token: string; records: string[] },
): void {
  for (const text of [JSON.stringify(result), records.join('')]) {
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/https?:|api\.github\.com|storage\.example/);
  }
}

describe('security: errors from GitHub', () => {
  for (const { name, answer, code } of CASES) {
    it(`${name}: every tool says what went wrong, and shows neither the token nor a URL`, async () => {
      const server = await connectTools(answer);

      for (const call of callsOfEveryTool('acme/widgets')) {
        const result = await server.client.callTool(call);
        const error = errorOf(result);
        const expected =
          call.name === 'list_failed_runs' && code === 'job-not-found'
            ? 'not-found'
            : code;
        expect(error.code, call.name).toBe(expected);
        if (code === 'rate-limit') {
          expect(error).toHaveProperty('retryAfterSeconds');
        }
        expectNoLeak(result, server);
      }
      expect(server.requests.length).toBeGreaterThan(0);
    });
  }

  it('a timeout: every tool answers after 10 seconds, without the token', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const server = await connectTools(onTheApi(() => ({ delayMs: 60_000 })));

    for (const call of callsOfEveryTool('acme/widgets')) {
      const pending = server.client.callTool(call);
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;
      expect(errorOf(result).code, call.name).toBe('timeout');
      expectNoLeak(result, server);
    }
  });

  it('a log download that breaks and quotes its link shows neither the link nor the token', async () => {
    const log = jobLogAnswer('error: build failed');
    const server = await connectTools((request) => {
      const known = log(request);
      return request.url.startsWith(API_ORIGIN)
        ? known
        : { ...known, stopHalfway: 'error' };
    });

    for (const call of callsOfEveryTool('acme/widgets').slice(0, 3)) {
      const result = await server.client.callTool(call);
      expect(errorOf(result).code, call.name).toBe('log-download');
      expectNoLeak(result, server);
    }
  });
});
