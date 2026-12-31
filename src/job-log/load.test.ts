import { describe, expect, it } from 'vitest';

import {
  createFakeGithub,
  type FakeAnswer,
  type RecordedRequest,
} from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { createGithubClient, GithubRequestError } from '../github/client.ts';
import { createRequestLimit, monotonicClock } from '../github/request-limit.ts';
import { JobLogError, loadJobLog } from './load.ts';

const token = fakeSecrets.githubToken();
const JOB_URL = 'https://api.github.com/repos/acme/widgets/actions/jobs/42';
const LINK = 'https://storage.example.test/logs/42?sig=secret-download-link';

function job(overrides: Record<string, unknown> = {}): FakeAnswer {
  return {
    body: JSON.stringify({
      id: 42,
      status: 'completed',
      conclusion: 'failure',
      url: JOB_URL,
      name: 'build',
      run_id: 7,
      head_branch: 'main',
      runner_name: 'a person-visible name',
      steps: [{ name: 'Run tests', status: 'completed' }],
      ...overrides,
    }),
  };
}

function setup(
  logText: string | Uint8Array = '2026-12-18T12:00:00.0000000Z hello\n',
  jobAnswer: FakeAnswer = job(),
) {
  const github = createFakeGithub({
    answer(request: RecordedRequest) {
      if (request.url === JOB_URL) return jobAnswer;
      if (request.url === `${JOB_URL}/logs`) {
        return { status: 302, headers: { location: LINK } };
      }
      if (request.url === LINK) {
        return typeof logText === 'string'
          ? { body: logText }
          : { bytes: logText };
      }
      return undefined;
    },
  });
  const client = createGithubClient({
    token,
    fetch: github.fetch,
    requestLimit: createRequestLimit(monotonicClock),
  });
  return { github, client };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
}

describe('loadJobLog', () => {
  it('returns the log redacted, split into lines', async () => {
    const secret = fakeSecrets.githubToken();
    const { client } = setup(`first line\nuse ${secret} here\nlast line\n`);

    const log = await loadJobLog(client, 'acme/widgets', 42);

    expect(log.text).not.toContain(secret);
    expect(log.text).toContain('[REDACTED:');
    expect(log.lines[0]).toBe('first line');
    expect(log.lines.slice(0, 3)).toEqual([
      'first line',
      expect.stringContaining('[REDACTED:'),
      'last line',
    ]);
    expect(Object.values(log.counts).reduce((a, b) => a + b, 0)).toBe(1);
  });

  it('asks for the job before the log, and sends only reads', async () => {
    const { client, github } = setup();

    await loadJobLog(client, 'acme/widgets', 42);

    expect(github.requests.map((r) => r.url)).toEqual([
      JOB_URL,
      `${JOB_URL}/logs`,
      LINK,
    ]);
    expect(github.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('answers a job of another repository as a job that does not exist', async () => {
    const other = job({
      url: 'https://api.github.com/repos/other/widgets/actions/jobs/42',
    });
    const { client, github } = setup(undefined, other);
    const missing = setup(undefined, {
      status: 404,
      body: JSON.stringify({ message: 'Not Found' }),
    });

    const mismatch = await failureOf(loadJobLog(client, 'acme/widgets', 42));
    const notFound = await failureOf(
      loadJobLog(missing.client, 'acme/widgets', 42),
    );

    expect(mismatch).toBeInstanceOf(JobLogError);
    expect((mismatch as JobLogError).failure).toBe('job-not-found');
    expect((mismatch as JobLogError).message).toBe(
      (notFound as JobLogError).message,
    );
    expect(github.requests.map((r) => r.url)).toEqual([JOB_URL]);
  });

  it('compares the repository without letter case, as GitHub does', async () => {
    const { client } = setup(
      undefined,
      job({ url: JOB_URL.replace('acme/widgets', 'Acme/Widgets') }),
    );

    await expect(loadJobLog(client, 'acme/widgets', 42)).resolves.toBeDefined();
  });

  it('treats a url of another shape as a job that is not in this repository', async () => {
    const { client } = setup(
      undefined,
      job({ url: 'https://example.test/jobs/42' }),
    );

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect((error as JobLogError).failure).toBe('job-not-found');
  });

  it('answers a running job of another repository as not found, not as running', async () => {
    const { client } = setup(
      undefined,
      job({
        status: 'in_progress',
        url: 'https://api.github.com/repos/other/widgets/actions/jobs/42',
      }),
    );

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect((error as JobLogError).failure).toBe('job-not-found');
  });

  it('refuses a url whose job id is another, when the id field matches', async () => {
    const { client } = setup(
      undefined,
      job({ url: JOB_URL.replace('/jobs/42', '/jobs/43') }),
    );

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect((error as JobLogError).failure).toBe('job-not-found');
  });

  it('refuses an answer for another job id', async () => {
    const { client, github } = setup(undefined, job({ id: 43 }));

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect((error as JobLogError).failure).toBe('job-not-found');
    expect(github.requests).toHaveLength(1);
  });

  it.each(['queued', 'in_progress', 'waiting', 'pending', 'requested'])(
    'refuses a job that is %s, before it asks for the log',
    async (status) => {
      const { client, github } = setup(undefined, job({ status }));

      const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

      expect((error as JobLogError).failure).toBe('job-running');
      expect(github.requests).toHaveLength(1);
    },
  );

  it.each([
    ['no status', { status: undefined }],
    ['a status of another type', { status: 7 }],
    ['no url', { url: undefined }],
    ['an id that is not a number', { id: '42' }],
  ])('refuses an answer with %s', async (_name, overrides) => {
    const { client, github } = setup(undefined, job(overrides));

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect(error).toBeInstanceOf(JobLogError);
    expect((error as JobLogError).failure).toBe('unexpected-answer');
    expect(github.requests).toHaveLength(1);
  });

  it('turns a log that is not text into a fixed error with no log content', async () => {
    const { client } = setup(Uint8Array.from([0x68, 0x69, 0, 0xff]));

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect((error as JobLogError).failure).toBe('log-not-text');
    expect((error as JobLogError).message).not.toMatch(/file/i);
  });

  it('refuses an empty log', async () => {
    const { client } = setup('  \n');

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect((error as JobLogError).failure).toBe('log-empty');
  });

  it('GR-001: the error of a log that redaction refuses has no cause, which holds the log', async () => {
    const long = 'Q'.repeat(60_000);
    const { client } = setup(`pwd=QQQQQQQQ\npwd=${long}\n${long}${long}`);

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect((error as JobLogError).failure).toBe('redaction-failed');
    expect(error).not.toHaveProperty('cause');
  }, 30_000);

  it('lets a GitHub failure through, such as an expired log', async () => {
    const github = createFakeGithub({
      answer(request) {
        if (request.url === JOB_URL) return job();
        if (request.url === `${JOB_URL}/logs`) return { status: 410 };
        return undefined;
      },
    });
    const client = createGithubClient({
      token,
      fetch: github.fetch,
      requestLimit: createRequestLimit(monotonicClock),
    });

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect(error).toBeInstanceOf(GithubRequestError);
    expect((error as GithubRequestError).failure).toBe('log-expired');
  });

  it('says that a job has no log when GitHub gave the job but not its log', async () => {
    const github = createFakeGithub({
      answer(request) {
        if (request.url === JOB_URL) return job();
        if (request.url === `${JOB_URL}/logs`) return { status: 404 };
        return undefined;
      },
    });
    const client = createGithubClient({
      token,
      fetch: github.fetch,
      requestLimit: createRequestLimit(monotonicClock),
    });

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    expect((error as JobLogError).failure).toBe('log-missing');
    expect((error as JobLogError).message).not.toBe(
      new JobLogError('job-not-found').message,
    );
  });

  it('gives the time until its 2 requests may go when the limit refuses the second', async () => {
    const clock = { ms: 0 };
    const requestLimit = createRequestLimit(() => clock.ms);
    // Request n is sent at n seconds.
    for (let n = 1; n <= 59; n += 1) {
      clock.ms = n * 1000;
      requestLimit.take();
    }
    const client = createGithubClient({
      token,
      fetch: setup().github.fetch,
      requestLimit,
    });

    const error = await failureOf(loadJobLog(client, 'acme/widgets', 42));

    // The second oldest request leaves the minute at 62 seconds.
    expect(error).toMatchObject({
      failure: 'request-limit',
      retryAfterSeconds: 3,
    });
  });

  it('returns only the redacted fields, and nothing of the original', async () => {
    const secret = fakeSecrets.githubToken();
    const { client } = setup(`leak ${secret}\n`);

    const log = await loadJobLog(client, 'acme/widgets', 42);

    expect(Object.keys(log).sort()).toEqual(['counts', 'lines', 'text']);
    expect(JSON.stringify(log)).not.toContain(secret);
  });
});
