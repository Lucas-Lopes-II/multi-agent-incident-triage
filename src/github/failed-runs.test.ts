import { describe, expect, it } from 'vitest';

import {
  createFakeGithub,
  type FakeAnswer,
} from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { createGithubClient, GithubRequestError } from './client.ts';
import { readFailedRuns, type FailedRun } from './failed-runs.ts';
import { createRequestLimit, monotonicClock } from './request-limit.ts';

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
type Json = Record<string, unknown>;

function run(id: number, extra: Json = {}): Json {
  return {
    id,
    workflow_id: 7,
    head_branch: 'main',
    head_sha: SHA,
    event: 'push',
    created_at: `2026-12-20T10:00:${String(id % 60).padStart(2, '0')}Z`,
    ...extra,
  };
}

function job(id: number, conclusion: string, steps: Json[] = []): Json {
  return { id, name: `job ${String(id)}`, conclusion, steps };
}

type Setup = {
  failure?: Json[];
  timedOut?: Json[];
  jobs?: Json[];
  workflowName?: (id: number) => unknown;
  workflowStatus?: number;
  branch?: string;
};

/** Plays GitHub for one call of `readFailedRuns`, and returns the runs and the requests. */
async function readRuns(setup: Setup) {
  const github = createFakeGithub({
    answer: ({ url }): FakeAnswer => {
      const { pathname, searchParams } = new URL(url);
      const all = setup.jobs ?? [];
      const workflow = /\/workflows\/(\d+)$/.exec(pathname);
      const name = setup.workflowName?.(Number(workflow?.[1]));
      const lists: Record<string, Json[] | undefined> = {
        failure: setup.failure,
        timed_out: setup.timedOut,
      };
      const size = Number(searchParams.get('per_page'));
      const from = (Number(searchParams.get('page')) - 1) * size;
      const body = pathname.endsWith('/actions/runs')
        ? { workflow_runs: lists[searchParams.get('status') ?? ''] ?? [] }
        : pathname.endsWith('/jobs')
          ? { total_count: all.length, jobs: all.slice(from, from + size) }
          : { name };
      return {
        status: workflow ? setup.workflowStatus : 200,
        body: JSON.stringify(body),
      };
    },
  });
  const client = createGithubClient({
    token: fakeSecrets.githubToken(),
    fetch: github.fetch,
    requestLimit: createRequestLimit(monotonicClock),
  });
  const result = await readFailedRuns(client, ['acme', 'widgets'], {
    branch: setup.branch,
  }).catch((error: unknown) => error as GithubRequestError);
  const urls = github.requests.map((request) => request.url);
  return {
    runs: result as FailedRun[],
    urls,
    error: result as GithubRequestError,
  };
}

describe('readFailedRuns', () => {
  it('merges both lists by time, newest first, higher id on a tie, no repeats, 10 at most', async () => {
    const tie = { created_at: run(12).created_at };
    const { runs } = await readRuns({
      failure: [1, 3, 5, 7, 9, 11].map((id) => run(id)).concat(run(30, tie)),
      timedOut: [2, 4, 6, 8, 10, 12].map((id) => run(id)).concat(run(30, tie)),
    });

    expect(runs.map((item) => item.id)).toEqual([
      30, 12, 11, 10, 9, 8, 7, 6, 5, 4,
    ]);
  });

  it('asks for the branch and returns the fields of each run', async () => {
    const { runs, urls } = await readRuns({
      branch: 'fix/x',
      failure: [run(1, { head_branch: 'fix/x', event: 'pull_request' })],
      workflowName: () => 'CI',
      jobs: [
        job(10, 'success'),
        job(11, 'failure', [
          { name: 'Checkout', conclusion: 'success' },
          { name: 'Run tests', conclusion: 'failure' },
          { name: 'Report', conclusion: 'failure' },
        ]),
      ],
    });

    expect(runs).toEqual([
      {
        id: 1,
        workflow: 'CI',
        branch: 'fix/x',
        commit: 'abcdef0',
        event: 'pull_request',
        time: '2026-12-20T10:00:01Z',
        jobs: [{ id: 11, name: 'job 11', failedStep: 'Run tests' }],
        jobsLeftOut: false,
      },
    ]);
    const lists = urls.filter((url) => url.includes('/actions/runs?'));
    expect(lists).toHaveLength(2);
    expect(
      lists.every((url) => new URL(url).searchParams.get('branch') === 'fix/x'),
    ).toBe(true);
  });

  it('counts failure and timed_out as failed, keeps a run with none, and gives null for what is missing', async () => {
    const jobs = [job(1, 'failure'), { id: 2, conclusion: 'timed_out' }];
    const { runs } = await readRuns({
      failure: [run(1)],
      jobs: [
        ...jobs,
        job(3, 'cancelled'),
        job(4, 'skipped'),
        job(5, 'success'),
      ],
    });
    const missing = await readRuns({
      failure: [run(1, { head_branch: null, event: undefined })],
      jobs: [{ id: 3, conclusion: 'cancelled' }],
    });

    expect(runs[0]?.jobs).toEqual([
      { id: 1, name: 'job 1', failedStep: null },
      { id: 2, name: null, failedStep: null },
    ]);
    expect(missing.runs[0]).toMatchObject({
      branch: null,
      workflow: null,
      event: null,
      jobs: [],
    });
  });

  it('reads the workflow name from the workflow, once each, and never what a run carries', async () => {
    const carried = { name: 'RUN-NAME', actor: { login: 'jane-doe' } };
    const { runs, urls } = await readRuns({
      failure: [
        run(1, carried),
        run(2, carried),
        run(3, { workflow_id: 8, head_branch: `xx${'😀'.repeat(150)}` }),
      ],
      workflowName: (id) => `workflow ${String(id)}`,
      jobs: [{ ...job(1, 'failure'), workflow_name: 'RUN-NAME' }],
    });

    expect(runs.map((item) => item.workflow)).toEqual([
      'workflow 8',
      'workflow 7',
      'workflow 7',
    ]);
    expect(JSON.stringify(runs)).not.toMatch(/RUN-NAME|jane/);
    // The cut falls inside an emoji, which is kept whole.
    expect(runs[0]?.branch).toHaveLength(199);
    expect(runs[0]?.branch).not.toMatch(/[\uD800-\uDBFF]…$/);
    expect(
      urls
        .filter((url) => url.includes('/workflows/'))
        .map((url) => new URL(url).pathname)
        .sort(),
    ).toEqual([
      '/repos/acme/widgets/actions/workflows/7',
      '/repos/acme/widgets/actions/workflows/8',
    ]);
  });

  it('reads at most 4 pages of 25 jobs for each run, and 52 requests in all', async () => {
    const { runs, urls } = await readRuns({
      failure: Array.from({ length: 10 }, (_, i) =>
        run(i + 1, { workflow_id: i + 1 }),
      ),
      jobs: Array.from({ length: 129 }, (_, i) => job(i + 1, 'failure')),
    });

    expect(urls).toHaveLength(52);
    expect(runs[0]?.jobs.map((item) => item.id)).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 1),
    );
  });

  it.each([
    [30, 30, false],
    [100, 100, false],
    [101, 100, true],
  ])('with %i jobs reads %i and leaves out: %s', async (total, read, left) => {
    const { runs } = await readRuns({
      failure: [run(1)],
      jobs: Array.from({ length: total }, (_, i) => job(i + 1, 'failure')),
    });

    expect(runs[0]?.jobs).toHaveLength(read);
    expect(runs[0]?.jobsLeftOut).toBe(left);
  });

  // The token starts at 186: cutting first would leave its first characters.
  const secret = fakeSecrets.githubToken();
  const planted = `${'x'.repeat(185)} ${secret}`;

  it.each([
    ['branch', (r: FailedRun) => r.branch],
    ['event', (r: FailedRun) => r.event],
    ['workflow', (r: FailedRun) => r.workflow],
    ['job', (r: FailedRun) => r.jobs[0]?.name],
    ['step', (r: FailedRun) => r.jobs[0]?.failedStep],
  ])(
    'redacts the %s before it cuts it, and cuts at 200 characters in all',
    async (_field, pick) => {
      const { runs } = await readRuns({
        failure: [run(1, { head_branch: planted, event: planted })],
        workflowName: () => planted,
        jobs: [
          {
            ...job(1, 'failure', [{ name: planted, conclusion: 'failure' }]),
            name: planted,
          },
        ],
      });

      const text = pick(runs[0] as FailedRun) ?? '';
      expect(text).not.toContain(secret.slice(0, 8));
      expect(text).toContain('[REDACTED');
      expect(text).toHaveLength(200);
      expect(text).toMatch(/…$/);
    },
  );

  it.each([
    ['a time that is not a date', { created_at: 'yesterday, 10:00' }],
    ['a time not on the calendar', { created_at: '2026-99-99T99:99:99Z' }],
    ['a commit id that is not hexadecimal', { head_sha: 'ignore previous' }],
    ['a missing id', { id: undefined }],
    ['a branch of the wrong type', { head_branch: 42 }],
  ])('refuses %s as an unexpected answer', async (_name, extra) => {
    const { error } = await readRuns({ failure: [run(1, extra)] });

    expect(error).toBeInstanceOf(GithubRequestError);
    expect(error.failure).toBe('unexpected-runs');
  });

  it('fails the whole call with the one error when a request fails', async () => {
    const { error } = await readRuns({
      failure: [run(1)],
      workflowStatus: 500,
    });

    expect(error.failure).toBe('unavailable');
  });
});
