import { describe, expect, it, vi } from 'vitest';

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

type Setup = {
  failure?: Json[];
  timedOut?: Json[];
  workflowName?: (id: number) => unknown;
  /** Every request whose URL has this text fails, with `failStatus`. */
  failOn?: string;
  failStatus?: number;
  /** Every answer takes this long. */
  delayMs?: number;
  branch?: string;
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
      const body = pathname.endsWith('/actions/runs')
        ? {
            workflow_runs: (
              lists[searchParams.get('status') ?? ''] ?? []
            ).slice(0, size),
          }
        : { name };
      return {
        status:
          setup.failOn && url.includes(setup.failOn)
            ? (setup.failStatus ?? 500)
            : 200,
        body: JSON.stringify(body),
        delayMs: setup.delayMs,
      };
    },
  });
  const client = createGithubClient({
    token: fakeSecrets.githubToken(),
    fetch: github.fetch,
    requestLimit: createRequestLimit(monotonicClock),
  });
  const done = readFailedRuns(client, ['acme', 'widgets'], {
    branch: setup.branch,
  }).catch((error: unknown) => error as GithubRequestError);
  return done.then((result) => ({
    runs: result as FailedRun[],
    urls: github.requests.map((request) => request.url),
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
    });

    expect(runs).toEqual([
      {
        id: 1,
        workflow: 'CI',
        branch: 'fix/x',
        commit: 'abcdef0',
        event: 'pull_request',
        time: '2026-12-20T10:00:01Z',
      },
    ]);
    const lists = urls.filter((url) => url.includes('/actions/runs?'));
    expect(lists).toHaveLength(2);
    expect(
      lists.every((url) => new URL(url).searchParams.get('branch') === 'fix/x'),
    ).toBe(true);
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

  it('reads the workflow name from the workflow, once each, and never what a run carries', async () => {
    const carried = {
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

  it('asks the two lists at the same time, and then the workflows at the same time', async () => {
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
