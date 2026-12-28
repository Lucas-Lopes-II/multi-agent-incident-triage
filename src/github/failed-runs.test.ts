import { describe, expect, it, vi } from 'vitest';

import {
  createFakeGithub,
  OWN_RUN,
  type FakeAnswer,
} from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { createGithubClient, GithubRequestError } from './client.ts';
import {
  readFailedRuns,
  type FailedRun,
  type FailedRuns,
} from './failed-runs.ts';
import { createRequestLimit, monotonicClock } from './request-limit.ts';

const UNREDACTABLE = 'a name that fails in redaction';
vi.mock(import('../redaction/redact.ts'), async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    redact: (text) => {
      if (text === UNREDACTABLE) throw new real.RedactionError('failed');
      return real.redact(text);
    },
  };
});

const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
type Json = Record<string, unknown>;

function run(id: number, extra: Json = {}): Json {
  return {
    ...OWN_RUN,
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
  /** The jobs of a run, by its id. */
  jobs?: Json[] | ((runId: number) => Json[]);
  /** The count that every page gives, when it is not the number of jobs. */
  totalCount?: unknown;
  /** The count that each page gives, from the first one, when they are not the same. */
  countOfPages?: number[];
  workflowName?: (id: number) => unknown;
  /** Every request whose URL has this text fails, with `failStatus`. */
  failOn?: string | string[];
  failStatus?: number;
  /** Every answer takes this long, or only those whose URL has the text of `slowOn`. */
  delayMs?: number;
  slowOn?: string;
  branch?: string;
  requestLimit?: ReturnType<typeof createRequestLimit>;
};

/** Plays GitHub for one call of `readFailedRuns`, and returns the runs and the requests. */
function readRuns(setup: Setup) {
  const github = createFakeGithub({
    answer: ({ url }): FakeAnswer => {
      const { pathname, searchParams } = new URL(url);
      const workflow = /\/workflows\/(\d+)$/.exec(pathname);
      const name = setup.workflowName?.(Number(workflow?.[1]));
      // Only what was asked: the list of the exact status, as many runs as `per_page`.
      const lists: Record<string, Json[] | undefined> = {
        failure: setup.failure,
        timed_out: setup.timedOut,
      };
      const size = Number(searchParams.get('per_page'));
      const jobsOf = /\/runs\/(\d+)\/jobs$/.exec(pathname);
      const all =
        (typeof setup.jobs === 'function'
          ? setup.jobs(Number(jobsOf?.[1]))
          : setup.jobs) ?? [];
      // The page and the size that were asked: a missing one gives an empty page.
      const page = Number(searchParams.get('page'));
      const from = (page - 1) * size;
      const body = pathname.endsWith('/actions/runs')
        ? {
            workflow_runs: (
              lists[searchParams.get('status') ?? ''] ?? []
            ).slice(0, size),
          }
        : jobsOf
          ? {
              total_count: setup.countOfPages
                ? setup.countOfPages[page - 1]
                : 'totalCount' in setup
                  ? setup.totalCount
                  : all.length,
              jobs: all.slice(from, from + size),
            }
          : { name };
      return {
        status: [setup.failOn ?? []].flat().some((text) => url.includes(text))
          ? (setup.failStatus ?? 500)
          : 200,
        body: JSON.stringify(body),
        delayMs:
          setup.slowOn === undefined || url.includes(setup.slowOn)
            ? setup.delayMs
            : undefined,
      };
    },
  });
  const client = createGithubClient({
    token: fakeSecrets.githubToken(),
    fetch: github.fetch,
    requestLimit: setup.requestLimit ?? createRequestLimit(monotonicClock),
  });
  const done = readFailedRuns(client, ['acme', 'widgets'], {
    branch: setup.branch,
  }).catch((error: unknown) => error as GithubRequestError);
  return done.then((result) => ({
    runs: (result as FailedRuns).runs,
    mayBeMissing: (result as FailedRuns).mayBeMissing,
    urls: github.requests.map((request) => request.url),
    /** Grows when a request is sent after the call ended. */
    requests: github.requests,
    error: result as GithubRequestError,
  }));
}

describe('readFailedRuns', () => {
  it('merges both lists by time, not by id, higher id on a tie, no repeats, 10 at most', async () => {
    // Run 30 has the time of run 5, which is before it in the same list: the higher id is
    // first, and the run that is in both lists comes once.
    const old = { created_at: run(5).created_at };
    const { runs } = await readRuns({
      failure: [1, 3, 5, 7, 9, 11].map((id) => run(id)).concat(run(30, old)),
      timedOut: [2, 4, 6, 8, 10, 12].map((id) => run(id)).concat(run(30, old)),
    });

    expect(runs.map((item) => item.id)).toEqual([
      12, 11, 10, 9, 8, 7, 6, 30, 5, 4,
    ]);
  });

  it('asks each list for enough runs to fill the 10, and gives none for none', async () => {
    const { runs } = await readRuns({
      failure: Array.from({ length: 12 }, (_, i) => run(i + 1)),
    });
    const empty = await readRuns({});

    expect(runs).toHaveLength(10);
    expect(empty.runs).toEqual([]);
    expect(empty.urls).toHaveLength(2);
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
        fromFork: false,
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

  const fork = { head_repository: { id: 2 } };
  const deletedFork = { head_repository: null };
  /** The whole query of each list of runs. */
  const listsAsked = (urls: string[]) =>
    urls
      .filter((url) => url.includes('/actions/runs?'))
      .map((url) => Object.fromEntries(new URL(url).searchParams));

  it('keeps only the own runs of a branch, from lists of 100', async () => {
    const { runs, urls } = await readRuns({
      branch: 'main',
      // The newest ones are of forks, and 11 more of them come before the last own run.
      failure: [
        run(50, fork),
        run(49, deletedFork),
        run(48),
        ...Array.from({ length: 11 }, (_, i) => run(40 - i, fork)),
        run(2),
      ],
      timedOut: [run(47, fork), run(3)],
    });

    expect(runs.map((item) => [item.id, item.fromFork])).toEqual([
      [48, false],
      [3, false],
      [2, false],
    ]);
    const asked = { per_page: '100', exclude_pull_requests: 'true' };
    expect(listsAsked(urls)).toMatchObject([asked, asked]);
  });

  it('without a branch, keeps every run and says which are from a fork, from lists of 10', async () => {
    // The repository can be a fork itself: only the ids say whose the code is.
    const ownFork = {
      repository: { id: 9, fork: true },
      head_repository: { id: 9, fork: true },
    };
    const { runs, urls, mayBeMissing } = await readRuns({
      failure: [run(4, fork), run(3, deletedFork), run(2, ownFork), run(1)],
    });

    expect(runs.map((item) => [item.id, item.fromFork])).toEqual([
      [4, true],
      [3, true],
      [2, false],
      [1, false],
    ]);
    expect(mayBeMissing).toBe(false);
    expect(listsAsked(urls)).toEqual([
      { status: 'failure', per_page: '10' },
      { status: 'timed_out', per_page: '10' },
    ]);
  });

  /** A list with this many runs of forks, and then this many own runs. */
  const listOf = (forks: number, own: number, firstId = 1) =>
    Array.from({ length: forks + own }, (_, i) =>
      run(firstId + i, i < forks ? fork : {}),
    );

  it.each([
    ['a full list has 9 own runs', listOf(91, 9), [], 9, true],
    ['a full list has 10 own runs', listOf(90, 10), [], 10, false],
    ['a full list has only own runs', listOf(0, 100), [], 10, false],
    ['a full list has no own run', listOf(100, 0), [], 0, true],
    ['a list of 99 has no own run', listOf(99, 0), [], 0, false],
    [
      'only the other list has 10',
      listOf(100, 0),
      listOf(0, 10, 500),
      10,
      true,
    ],
    ['the full list timed out', listOf(0, 10, 500), listOf(100, 0), 10, true],
  ])(
    'on a branch, when %s, says whether runs may be missing',
    async (_name, failure, timedOut, kept, missing) => {
      const result = await readRuns({ branch: 'main', failure, timedOut });

      expect(result.runs).toHaveLength(kept);
      expect(result.mayBeMissing).toBe(missing);
    },
  );

  it.each([
    ['no head repository field', { head_repository: undefined }],
    ['a head repository with no id', { head_repository: {} }],
    ['a head repository whose id is a text', { head_repository: { id: '1' } }],
    ['no repository', { repository: undefined }],
    ['a null repository', { repository: null }],
    ['a repository with no id', { repository: {} }],
  ])('refuses a run with %s, with a branch or not', async (_name, extra) => {
    for (const branch of ['main', undefined]) {
      const { error } = await readRuns({
        branch,
        failure: [run(2), run(1, extra)],
      });

      expect(error).toBeInstanceOf(GithubRequestError);
      expect(error.failure).toBe('unexpected-runs');
    }
  });

  it('gives null for a missing branch, event or workflow name', async () => {
    const { runs } = await readRuns({
      failure: [
        run(1, { head_branch: null, event: undefined, name: 'RUN-NAME' }),
      ],
    });

    // The workflow has no name, and the run's own `name` is not a fallback.
    expect(runs[0]).toMatchObject({
      branch: null,
      workflow: null,
      event: null,
    });
    expect(JSON.stringify(runs)).not.toContain('RUN-NAME');
  });

  it('counts failure and timed_out as failed, keeps a run with none, and gives null for a missing name', async () => {
    const { runs } = await readRuns({
      failure: [run(1)],
      jobs: [
        job(1, 'failure'),
        {
          id: 2,
          conclusion: 'timed_out',
          steps: [{ conclusion: 'timed_out' }],
        },
        job(3, 'cancelled'),
        job(4, 'skipped'),
        job(5, 'success'),
        // Running again: no conclusion yet, on the job and on its step.
        { ...job(6, 'x'), conclusion: null, steps: [{ conclusion: null }] },
        // The first failed step has no name: the next one is not a stand-in.
        job(7, 'failure', [
          { conclusion: 'failure' },
          { name: 'Report', conclusion: 'failure' },
        ]),
        // No name and no `steps` field at all.
        { id: 8, conclusion: 'failure' },
      ],
    });
    const none = await readRuns({
      failure: [run(1)],
      jobs: [job(3, 'cancelled')],
    });

    expect(runs[0]?.jobs).toEqual([
      { id: 1, name: 'job 1', failedStep: null },
      { id: 2, name: null, failedStep: null },
      { id: 7, name: 'job 7', failedStep: null },
      { id: 8, name: null, failedStep: null },
    ]);
    expect(none.runs[0]).toMatchObject({ jobs: [], jobsLeftOut: false });
  });

  it('never returns what a job carries, in any of its fields', async () => {
    const person = { login: 'jane-doe', email: 'jane@example.test' };
    const { runs } = await readRuns({
      failure: [run(1)],
      jobs: [
        {
          ...job(1, 'failure', [
            { name: 'Test', conclusion: 'failure', started_at: 'JANE-STEP' },
          ]),
          workflow_name: 'RUN-NAME jane-doe',
          display_title: 'COMMIT-MESSAGE jane-doe',
          head_branch: 'jane-doe/branch',
          head_sha: 'JANE-SHA',
          runner_name: 'jane-doe-runner',
          labels: ['jane-doe'],
          run_url: 'https://api.github.com/jane-doe',
          actor: person,
          triggering_actor: person,
          head_commit: { message: 'COMMIT-MESSAGE', author: person },
        },
      ],
    });

    expect(JSON.stringify(runs)).not.toMatch(
      /RUN-NAME|COMMIT-MESSAGE|jane|JANE|@example/,
    );
    expect(runs[0]?.jobs).toEqual([
      { id: 1, name: 'job 1', failedStep: 'Test' },
    ]);
  });

  it('reads the workflow name from the workflow, once each, and never what a run carries', async () => {
    const carried = {
      head_repository: {
        id: 2,
        full_name: 'jane-doe/widgets',
        owner: { login: 'jane-doe' },
      },
      name: 'RUN-NAME',
      display_title: 'DISPLAY-TITLE jane@example.test',
      actor: { login: 'jane-doe', email: 'jane@example.test' },
      triggering_actor: { login: 'trigger-doe' },
      head_commit: {
        message: 'COMMIT-MESSAGE',
        author: { name: 'Author Name', email: 'author@example.test' },
      },
    };
    const exact = 'e'.repeat(200);
    const { runs, urls } = await readRuns({
      failure: [
        run(1, { ...carried, event: exact }),
        run(2, carried),
        run(3, { workflow_id: 8, head_branch: `xx${'😀'.repeat(150)}` }),
      ],
      workflowName: (id) => `workflow ${String(id)}`,
    });

    expect(runs.map((item) => item.workflow)).toEqual([
      'workflow 8',
      'workflow 7',
      'workflow 7',
    ]);
    expect(JSON.stringify(runs)).not.toMatch(
      /RUN-NAME|DISPLAY-TITLE|jane|trigger-doe|COMMIT-MESSAGE|Author|@example/,
    );
    // A name of exactly 200 characters is not cut, and has no mark.
    expect(runs[2]?.event).toBe(exact);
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

  const jobsOfRun = (runId: number) =>
    Array.from({ length: 129 }, (_, i) => job(runId * 1000 + i + 1, 'failure'));

  it('reads at most 4 pages of 25 jobs for each run, and 52 requests in all', async () => {
    // Two full lists, mixed: only the 10 newest runs (11 to 20) get their jobs and workflow.
    const ids = Array.from({ length: 10 }, (_, i) => i * 2 + 1);
    const { runs, urls } = await readRuns({
      failure: ids.map((id) => run(id, { workflow_id: id })),
      timedOut: ids.map((id) => run(id + 1, { workflow_id: id + 1 })),
      jobs: jobsOfRun,
    });

    expect(runs.map((item) => item.id)).toEqual([
      20, 19, 18, 17, 16, 15, 14, 13, 12, 11,
    ]);
    expect(urls).toHaveLength(52);
    // Each run gets its own jobs, pages 1 to 4 in order, and none of page 5.
    for (const item of runs) {
      expect(item.jobs.map((j) => j.id)).toEqual(
        Array.from({ length: 100 }, (_, i) => item.id * 1000 + i + 1),
      );
      expect(item.jobsLeftOut).toBe(true);
    }
  });

  it('asks nothing about the runs of forks on a branch, and sends 52 requests at most', async () => {
    const { runs, urls } = await readRuns({
      branch: 'main',
      // Forks have the odd ids, each newer than an own run, and every run has its own workflow.
      failure: Array.from({ length: 20 }, (_, i) =>
        run(39 - i, { workflow_id: 39 - i, ...(i % 2 === 0 ? fork : {}) }),
      ),
      jobs: jobsOfRun,
    });

    const ofFork = /\/(runs|workflows)\/\d[13579](\/|$)/;
    expect(urls.filter((url) => ofFork.test(url))).toEqual([]);
    expect(urls).toHaveLength(52);
    const own = [38, 36, 34, 32, 30, 28, 26, 24, 22, 20];
    expect(runs.map((item) => item.id)).toEqual(own);
  });

  it.each([
    [30, 30, false],
    [100, 100, false],
    [101, 100, true],
  ])('with %i jobs reads %i, and leaves out: %s', async (total, read, left) => {
    const { runs, urls } = await readRuns({
      failure: [run(1)],
      jobs: Array.from({ length: total }, (_, i) => job(i + 1, 'failure')),
    });

    expect(runs[0]?.jobs).toHaveLength(read);
    expect(runs[0]?.jobsLeftOut).toBe(left);
    // Every page once: 2 lists, 1 workflow, and the pages of the run.
    expect(urls.filter((url) => url.includes('/jobs?'))).toHaveLength(
      Math.min(4, Math.ceil(total / 25)),
    );
  });

  it('leaves jobs out when the pages hold fewer different jobs than were promised', async () => {
    const jobs = Array.from({ length: 45 }, (_, i) => job(i + 1, 'failure'));
    // 60 entries on the pages, but 15 of them are repeats of jobs already listed.
    const repeats = [...jobs, ...jobs.slice(0, 15)];
    const fewer = await readRuns({
      failure: [run(1)],
      jobs,
      totalCount: 60,
    });
    const hidden = await readRuns({
      failure: [run(1)],
      jobs: repeats,
      totalCount: 60,
    });

    expect(fewer.error).not.toBeInstanceOf(Error);
    expect(fewer.runs[0]?.jobs).toHaveLength(45);
    expect(fewer.runs[0]?.jobsLeftOut).toBe(true);
    expect(hidden.runs[0]?.jobs.map((j) => j.id)).toEqual(
      jobs.map((j) => j['id']),
    );
    expect(hidden.runs[0]?.jobsLeftOut).toBe(true);
  });

  it.each([
    ['grows on the last page', [75, 75, 76]],
    ['grows on a page in the middle only', [75, 76, 75]],
    ['was larger on the first page', [76, 75, 75, 75]],
  ])('leaves jobs out when the count %s', async (_name, countOfPages) => {
    // The pages that were asked hold 75 jobs, and one of their counts knew about another.
    const { runs } = await readRuns({
      failure: [run(1)],
      jobs: Array.from({ length: 75 }, (_, i) => job(i + 1, 'failure')),
      countOfPages,
    });

    expect(runs[0]?.jobs).toHaveLength(75);
    expect(runs[0]?.jobsLeftOut).toBe(true);
  });

  it('lists a repeated job once, and leaves nothing out when the count is met', async () => {
    const { runs } = await readRuns({
      failure: [run(1)],
      jobs: [job(1, 'failure'), job(2, 'failure'), job(1, 'failure')],
      totalCount: 2,
    });

    expect(runs[0]?.jobs.map((j) => j.id)).toEqual([1, 2]);
    expect(runs[0]?.jobsLeftOut).toBe(false);
  });

  it('fails the whole call when a later page of jobs fails, with no partial list', async () => {
    const { error, runs } = await readRuns({
      failure: [run(1)],
      jobs: jobsOfRun,
      failOn: 'page=3',
    });

    expect(error).toBeInstanceOf(GithubRequestError);
    expect(error.failure).toBe('unavailable');
    expect(Array.isArray(runs)).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['a text', '60'],
    ['negative', -1],
    ['not whole', 2.5],
  ])('refuses a count of jobs that is %s', async (_name, totalCount) => {
    const { error } = await readRuns({
      failure: [run(1)],
      jobs: [job(1, 'failure')],
      totalCount,
    });

    expect(error).toBeInstanceOf(GithubRequestError);
    expect(error.failure).toBe('unexpected-runs');
  });

  it.each([
    ['a string', '7'],
    ['zero', 0],
    ['a decimal', 1.5],
  ])('refuses a job whose id is %s', async (_name, id) => {
    const { error } = await readRuns({
      failure: [run(1)],
      jobs: [{ ...job(1, 'failure'), id }],
    });

    expect(error).toBeInstanceOf(GithubRequestError);
    expect(error.failure).toBe('unexpected-runs');
  });

  // The token starts at 186: cutting first would leave its first characters.
  const secret = fakeSecrets.githubToken();
  const planted = `${'x'.repeat(185)} ${secret}`;

  it.each([
    ['branch', (r: FailedRun) => r.branch],
    ['event', (r: FailedRun) => r.event],
    ['workflow', (r: FailedRun) => r.workflow],
  ])(
    'redacts the %s before it cuts it, and cuts at 200 characters in all',
    async (_field, pick) => {
      const { runs } = await readRuns({
        failure: [run(1, { head_branch: planted, event: planted })],
        workflowName: () => planted,
      });

      const text = pick(runs[0] as FailedRun) ?? '';
      expect(text).not.toContain(secret.slice(0, 8));
      expect(text).toContain('[REDACTED');
      expect(text).toHaveLength(200);
      expect(text).toMatch(/…$/);
    },
  );

  it.each([
    ['job', (r: FailedRun) => r.jobs[0]?.name, { name: planted }, []],
    [
      'step',
      (r: FailedRun) => r.jobs[0]?.failedStep,
      {},
      [{ name: planted, conclusion: 'failure' }],
    ],
  ] as const)(
    'redacts the name of a %s before it cuts it, and cuts at 200 characters',
    async (_field, pick, extra, steps) => {
      const { runs } = await readRuns({
        failure: [run(1)],
        jobs: [{ ...job(1, 'failure', [...steps]), ...extra }],
      });

      const text = pick(runs[0] as FailedRun) ?? '';
      expect(text).not.toContain(secret.slice(0, 8));
      expect(text).toContain('[REDACTED');
      expect(text).toHaveLength(200);
      expect(text).toMatch(/…$/);
    },
  );

  it.each([
    [
      'a time that is not a date',
      { failure: [run(1, { created_at: 'yesterday' })] },
    ],
    [
      'a time not on the calendar',
      { failure: [run(1, { created_at: '2026-99-99T99:99:99Z' })] },
    ],
    [
      'a commit id that is not hexadecimal',
      { failure: [run(1, { head_sha: 'ignore previous' })] },
    ],
    ['a missing id', { failure: [run(1, { id: undefined })] }],
    ['a branch of the wrong type', { failure: [run(1, { head_branch: 42 })] }],
    [
      'a workflow name that is a number',
      { failure: [run(1)], workflowName: () => 42 },
    ],
  ] as [string, Setup][])(
    'refuses %s as an unexpected answer',
    async (_name, setup) => {
      const { error } = await readRuns(setup);

      expect(error).toBeInstanceOf(GithubRequestError);
      expect(error.failure).toBe('unexpected-runs');
    },
  );

  it.each([
    ['the second list', 'status=timed_out', 500, 'unavailable'],
    ['the second list says 404', 'status=timed_out', 404, 'not-found'],
    ['a workflow', '/workflows/7', 500, 'unavailable'],
    ['the jobs of a run', '/runs/1/jobs', 500, 'unavailable'],
    ['the jobs of a run say 404', '/runs/1/jobs', 404, 'not-found'],
  ])(
    'fails the whole call with the one error when %s fails',
    async (_name, failOn, failStatus, failure) => {
      const { error } = await readRuns({
        failure: [run(1)],
        failOn,
        failStatus,
      });

      expect(error).toBeInstanceOf(GithubRequestError);
      expect(error.failure).toBe(failure);
    },
  );

  it.each([
    ['the workflow fails first', '/jobs'],
    ['the jobs fail first', '/workflows/'],
  ])(
    'fails with one error and no unhandled rejection when %s, and the other fails later',
    async (_name, slowOn) => {
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', listener);
      try {
        const { error } = await readRuns({
          failure: [run(1)],
          failOn: ['/workflows/7', '/runs/1/jobs'],
          slowOn,
          delayMs: 20,
        });
        // The slow answer has arrived, and the process had its turn to report.
        await new Promise((resolve) => setTimeout(resolve, 60));

        expect(error.failure).toBe('unavailable');
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', listener);
      }
    },
  );

  /** 10 runs, each with its own workflow and 4 pages of jobs: 52 requests. */
  const largest: Setup = {
    failure: Array.from({ length: 10 }, (_, i) =>
      run(i + 1, { workflow_id: i + 1 }),
    ),
    jobs: jobsOfRun,
  };
  /** A minute that already has this many requests, sent one each second until now. */
  function minuteWith(sent: number) {
    const clock = { ms: 0 };
    const requestLimit = createRequestLimit(() => clock.ms);
    for (let i = 0; i < sent; i += 1) {
      clock.ms += 1000;
      requestLimit.take();
    }
    return { clock, requestLimit };
  }

  // The first page of run 1 comes after the error, and it has 3 more. Before the error go 2
  // lists, 10 workflows and 10 first pages; or 19 requests, when the limit has room for 19; or
  // all of them, because names are cleaned last.
  it.each<[string, Setup, object, number]>([
    [
      'the rate limit of GitHub refuses the jobs of a run',
      { failOn: '/runs/10/jobs', failStatus: 429 },
      { failure: 'rate-limit' },
      22,
    ],
    [
      'a workflow has another shape',
      { workflowName: (id) => (id === 10 ? 42 : 'CI') },
      { failure: 'unexpected-runs' },
      22,
    ],
    [
      'a page of jobs has another shape',
      {
        jobs: (id) =>
          id === 10 ? [{ ...job(1, 'failure'), id: '1' }] : jobsOfRun(id),
      },
      { failure: 'unexpected-runs' },
      22,
    ],
    ['our own limit is met', minuteWith(41), { failure: 'request-limit' }, 19],
    [
      'the branch of a run cannot be redacted',
      { failure: [run(1), run(10, { head_branch: UNREDACTABLE })] },
      { name: 'RedactionError' },
      11,
    ],
  ])(
    'sends no new request after %s (NFR-004)',
    async (_name, failing, expected, sent) => {
      const { error, urls, requests } = await readRuns({
        ...largest,
        ...failing,
        slowOn: '/runs/1/jobs',
        delayMs: 20,
      });
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(error).toMatchObject(expected);
      expect([urls.length, requests.length]).toEqual([sent, sent]);
    },
  );

  it('gives a wait after which the largest list has room, and not 1 second more', async () => {
    const { clock, requestLimit } = minuteWith(60);
    const setup = { ...largest, requestLimit };

    const { error } = await readRuns(setup);

    clock.ms += (error.retryAfterSeconds ?? 0) * 1000;
    const { runs, urls } = await readRuns(setup);
    expect(runs).toHaveLength(10);
    // One request leaves the minute each second.
    expect(error.retryAfterSeconds).toBe(urls.length);
  });

  it('gives a null name to a run whose workflow answers 404, and keeps the others', async () => {
    const { runs } = await readRuns({
      failure: [run(2, { workflow_id: 8 }), run(1)],
      workflowName: (id) => `workflow ${String(id)}`,
      failOn: '/workflows/7',
      failStatus: 404,
    });

    expect(runs.map((item) => [item.id, item.workflow])).toEqual([
      [2, 'workflow 8'],
      [1, null],
    ]);
  });

  it('asks the later pages of a run at the same time', async () => {
    vi.useFakeTimers();
    try {
      let finished = false;
      void readRuns({
        failure: [run(1)],
        jobs: jobsOfRun,
        delayMs: 1000,
      }).then(() => (finished = true));

      // Lists, then the first page and the workflow, then pages 2 to 4: three rounds.
      await vi.advanceTimersByTimeAsync(3000);

      expect(finished).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks the two lists at the same time, and then the workflows and the first pages at the same time', async () => {
    vi.useFakeTimers();
    try {
      let finished = false;
      void readRuns({
        failure: [run(1), run(2, { workflow_id: 8 })],
        delayMs: 1000,
      }).then(() => (finished = true));

      await vi.advanceTimersByTimeAsync(2000);

      expect(finished).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
