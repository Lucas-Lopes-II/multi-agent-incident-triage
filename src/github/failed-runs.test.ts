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
  totalJobs?: number;
  workflowName?: (id: number) => unknown;
  workflowStatus?: number;
  branch?: string;
};

/** Plays GitHub for one call of `readFailedRuns`, and returns the runs and the requests. */
async function readRuns(setup: Setup) {
  const json = (body: unknown, status = 200): FakeAnswer => ({
    status,
    body: JSON.stringify(body),
  });
  const github = createFakeGithub({
    answer: ({ url }) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/actions/runs')) {
        const list =
          searchParams.get('status') === 'failure'
            ? setup.failure
            : setup.timedOut;
        return json({ workflow_runs: list ?? [] });
      }
      if (/\/runs\/\d+\/jobs$/.test(pathname)) {
        const jobs = setup.jobs ?? [];
        return json({ total_count: setup.totalJobs ?? jobs.length, jobs });
      }
      const workflow = /\/workflows\/(\d+)$/.exec(pathname);
      if (workflow) {
        const name = setup.workflowName?.(Number(workflow[1]));
        return json(name === undefined ? {} : { name }, setup.workflowStatus);
      }
      return undefined;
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
    const tie = { created_at: '2026-12-20T09:00:00Z' };
    const { runs } = await readRuns({
      failure: [1, 3, 5, 7, 9, 11].map((id) => run(id)).concat(run(21, tie)),
      timedOut: [2, 4, 6, 8, 10, 12].map((id) => run(id)).concat(run(20, tie)),
    });
    const repeated = await readRuns({
      failure: [run(5, tie), run(9, tie)],
      timedOut: [run(9, tie), run(7, tie)],
    });

    expect(runs.map((item) => item.id)).toEqual([
      12, 11, 10, 9, 8, 7, 6, 5, 4, 3,
    ]);
    expect(repeated.runs.map((item) => item.id)).toEqual([9, 7, 5]);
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
    expect(urls.join(' ').split('branch=fix%2Fx')).toHaveLength(3);
  });

  it('counts failure and timed_out as failed, keeps a run with none, and gives null for what is missing', async () => {
    const { runs } = await readRuns({
      failure: [run(2), run(1)],
      jobs: [
        job(1, 'failure'),
        { id: 2, conclusion: 'timed_out' },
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
    const carried = {
      name: 'RUN-NAME-LOGIN',
      display_title: 'Fix login for jane@example.com',
      actor: { login: 'jane-doe' },
      head_commit: { message: 'a private message' },
    };
    const { runs, urls } = await readRuns({
      failure: [run(1, carried), run(2, carried), run(3, { workflow_id: 8 })],
      workflowName: (id) => `workflow ${String(id)}`,
      jobs: [{ ...job(1, 'failure'), workflow_name: 'RUN-NAME-LOGIN' }],
    });

    expect(runs.map((item) => item.workflow)).toEqual([
      'workflow 8',
      'workflow 7',
      'workflow 7',
    ]);
    expect(JSON.stringify(runs)).not.toMatch(/RUN-NAME|jane|private|Fix/);
    expect(urls.filter((url) => url.includes('/workflows/'))).toHaveLength(2);
  });

  it('reads at most 4 pages of 25 jobs for each run, and 52 requests in all', async () => {
    const { runs, urls } = await readRuns({
      failure: Array.from({ length: 10 }, (_, i) =>
        run(i + 1, { workflow_id: i + 1 }),
      ),
      totalJobs: 129,
      jobs: Array.from({ length: 25 }, (_, i) => job(i + 1, 'failure')),
    });

    const pages = urls.filter((url) => url.includes('/jobs?'));
    expect(pages).toHaveLength(40);
    expect(pages.every((url) => url.includes('per_page=25'))).toBe(true);
    expect(urls).toHaveLength(52);
    expect(runs[0]?.jobs).toHaveLength(100);
    expect(runs[0]?.jobsLeftOut).toBe(true);
  });

  it('redacts a name before it cuts it, and cuts at 200 characters in all', async () => {
    const secret = fakeSecrets.githubToken();
    const { runs } = await readRuns({
      failure: [run(1, { head_branch: '😀'.repeat(150) })],
      workflowName: () => `deploy ${secret}`,
      jobs: [
        job(1, 'failure', [
          // The token starts at 186: cutting first would leave its first characters.
          { name: `${'x'.repeat(185)} ${secret}`, conclusion: 'failure' },
        ]),
      ],
    });

    const step = runs[0]?.jobs[0]?.failedStep ?? '';
    expect(JSON.stringify(runs)).not.toContain(secret.slice(0, 8));
    expect(runs[0]?.workflow).toContain('[REDACTED');
    expect(step).toContain('[REDACTED');
    expect(step).toHaveLength(200);
    expect(step).toMatch(/…$/);
    expect(runs[0]?.branch).toHaveLength(199);
    expect(runs[0]?.branch).not.toMatch(/[\uD800-\uDBFF]…$/);
  });

  it.each([
    ['a time that is not a date', { created_at: 'yesterday, 10:00' }],
    [
      'a time that is not on the calendar',
      { created_at: '2026-99-99T99:99:99Z' },
    ],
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

    expect(error).toBeInstanceOf(GithubRequestError);
    expect(error.failure).toBe('unavailable');
  });
});
