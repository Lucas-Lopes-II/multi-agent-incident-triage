import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  failedRunsAnswer,
  jobLogAnswer,
  OWN_RUN,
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

  it('our own limit of requests gives list_failed_runs a wait, and the same call after it works (NFR-004)', async () => {
    // One failed run: the list needs only 4 requests, but it can need 52.
    const runs = failedRunsAnswer({
      failure: [
        {
          ...OWN_RUN,
          id: 1,
          workflow_id: 100,
          head_sha: 'abcdef0123456789abcdef0123456789abcdef01',
          created_at: '2026-12-20T10:00:00Z',
        },
      ],
    });
    const clock = { ms: 0 };
    const server = await connectTools(
      (request) => {
        const jobId = Number(/\/(?:jobs|logs)\/(\d+)/.exec(request.url)?.[1]);
        return jobLogAnswer('build failed', jobId)(request) ?? runs(request);
      },
      undefined,
      () => clock.ms,
    );
    const repository = 'acme/widgets';
    const readLog = (jobId: number) => ({
      name: 'read_job_log',
      arguments: { repository, jobId },
    });
    // A new log every second for 30 seconds: 60 requests, 2 for each log.
    for (let jobId = 1; jobId <= 30; jobId += 1) {
      const page = await server.client.callTool(readLog(jobId));
      expect(page.isError, `job ${String(jobId)}`).not.toBe(true);
      clock.ms += 1000;
    }
    const list = { name: 'list_failed_runs', arguments: { repository } };

    const refused = await server.client.callTool(list);

    // 26 of the 30 logs must leave the minute, and the 26th was read 5 seconds ago.
    expect(errorOf(refused)).toMatchObject({
      code: 'request-limit',
      retryAfterSeconds: 55,
    });
    expectNoLeak(refused, server);
    // The minute is still full, and a log that the session keeps needs no request (FR-012).
    const kept = await server.client.callTool(readLog(1));
    expect(kept.structuredContent).toMatchObject({ jobId: 1, totalLines: 1 });
    clock.ms += 55_000;
    const listed = await server.client.callTool(list);
    expect(listed.structuredContent).toMatchObject({ runs: [{ id: 1 }] });
  });
});
