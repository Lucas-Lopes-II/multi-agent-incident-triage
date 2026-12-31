import type { z } from 'zod';

import { sliceWhole } from '../context/select.ts';
import { redact } from '../redaction/redact.ts';
import {
  RunJobsAnswer,
  RunsAnswer,
  WorkflowAnswer,
  type RunAnswer,
  type RunJobAnswer,
} from './answers.ts';
import {
  GithubRequestError,
  type GithubCall,
  type GithubClient,
} from './client.ts';

const RUNS_KEPT = 10;
// The most that GitHub gives in one page, because runs of forks can fill the list of a branch.
const RUNS_READ_ON_BRANCH = 100;
const JOBS_PER_PAGE = 25;
const MAX_JOB_PAGES = 4;
const MAX_NAME_CHARS = 200;
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out']);
// One list for each conclusion. Each run has its pages of jobs, and can have its own workflow.
const MAX_REQUESTS = FAILED_CONCLUSIONS.size + RUNS_KEPT * (1 + MAX_JOB_PAGES);
const SHORT_COMMIT_CHARS = 7;

export type FailedJob = {
  id: number;
  name: string | null;
  failedStep: string | null;
};

export type FailedRun = {
  id: number;
  workflow: string | null;
  branch: string | null;
  commit: string;
  event: string | null;
  time: string;
  /** Its code comes from another repository, or from one that GitHub no longer names. */
  fromFork: boolean;
  jobs: FailedJob[];
  jobsLeftOut: boolean;
};

export type FailedRuns = {
  runs: FailedRun[];
  /** On a branch, runs of forks may have taken the place of runs that were never read. */
  mayBeMissing: boolean;
};

type Ask = <T>(request: (call: GithubCall) => Promise<T>) => Promise<T>;

/**
 * For the branches of one call that ask at the same time. After the first error, whatever it was,
 * no branch sends a new request, and each one that still asks gets that same error (NFR-004).
 */
function createAsk(call: GithubCall): Ask {
  let failure: { error: unknown } | undefined;
  return async (request) => {
    if (failure === undefined) {
      try {
        return await request(call);
      } catch (error) {
        failure ??= { error };
      }
    }
    throw failure.error;
  };
}

/**
 * The 10 newest runs that failed or timed out, and on a branch only the repository's own (FR-004).
 * One request that fails fails the whole call, with no partial list, no retry and no new request;
 * a workflow that answers 404 gives a null name.
 */
export async function readFailedRuns(
  client: Pick<GithubClient, 'forCall'>,
  [owner, name]: readonly [owner: string, name: string],
  { branch }: { branch?: string | undefined },
): Promise<FailedRuns> {
  const base = ['repos', owner, name, 'actions'];
  const github = client.forCall(MAX_REQUESTS);
  const ask = createAsk(github);

  const lists = await Promise.all(
    [...FAILED_CONCLUSIONS].map((status) =>
      readRunList(github, base, status, branch),
    ),
  );
  const runs = newest(lists.flatMap((list) => list.runs));

  // A run's own `name` can hold a login or a commit message, so the name comes from the workflow.
  const workflowNames = new Map(
    [...new Set(runs.map((run) => run.workflow_id))].map((id) => [
      id,
      ask((call) => readWorkflowName(call, base, id)),
    ]),
  );

  const answers = await Promise.all(
    runs.map(async (run) => {
      const [workflow, { jobs, leftOut }] = await Promise.all([
        workflowNames.get(run.workflow_id),
        readJobs(ask, base, run.id),
      ]);
      return { run, workflow, jobs, leftOut };
    }),
  );
  return {
    // Built when every answer is here, so a name that can't be cleaned leaves no branch asking.
    runs: answers.map(({ run, workflow, jobs, leftOut }) => ({
      id: run.id,
      workflow: workflow ?? null,
      branch: cleanName(run.head_branch),
      commit: run.head_sha.slice(0, SHORT_COMMIT_CHARS).toLowerCase(),
      event: cleanName(run.event),
      time: run.created_at,
      fromFork: isFromFork(run),
      jobs: jobs.filter(hasFailed).map(toFailedJob),
      jobsLeftOut: leftOut,
    })),
    mayBeMissing: lists.some((list) => list.mayBeMissing),
  };
}

/**
 * One list of runs. GitHub's `branch` filter also gives the runs of forks whose branch has the
 * same name, so on a branch they are left out here. Each list says by itself whether runs may be
 * missing: old runs that timed out could fill the 10, and hide failures that nobody read.
 */
async function readRunList(
  client: GithubCall,
  base: string[],
  status: string,
  branch: string | undefined,
): Promise<{ runs: RunAnswer[]; mayBeMissing: boolean }> {
  const read = branch === undefined ? RUNS_KEPT : RUNS_READ_ON_BRANCH;
  const { workflow_runs: runs } = parse(
    RunsAnswer,
    await client.get([...base, 'runs'], {
      status,
      per_page: String(read),
      // Nothing here reads the pull requests of a run, which can be half of a large answer.
      ...(branch === undefined
        ? {}
        : { branch, exclude_pull_requests: 'true' }),
    }),
  );
  if (branch === undefined) return { runs, mayBeMissing: false };
  const own = runs.filter((run) => !isFromFork(run));
  return {
    runs: own,
    mayBeMissing: runs.length >= read && own.length < RUNS_KEPT,
  };
}

// By id, and not by `fork`, because an allowed repository can be a fork itself.
const isFromFork = (run: RunAnswer) =>
  run.head_repository?.id !== run.repository.id;

async function readWorkflowName(
  client: GithubCall,
  base: string[],
  id: number,
) {
  try {
    const answer = await client.get([...base, 'workflows', String(id)]);
    return cleanName(parse(WorkflowAnswer, answer).name);
  } catch (error) {
    // A workflow that an organization requires lives in another repository: GitHub answers
    // 404 and has no safe source for its name. The run's own `name` is never one (GR-006).
    if (error instanceof GithubRequestError && error.failure === 'not-found') {
      return null;
    }
    throw error;
  }
}

/**
 * Pages of 25, at most 4. A run says that jobs were left out when the pages hold fewer different
 * jobs than the largest count that any of them gave: a run with over 100 jobs, or jobs that were
 * added or run again between two requests. A repeated job is listed once, so it cannot hide a
 * missing one.
 */
async function readJobs(ask: Ask, base: string[], runId: number) {
  const page = (number: number) =>
    ask(async (call) =>
      parse(
        RunJobsAnswer,
        await call.get([...base, 'runs', String(runId), 'jobs'], {
          per_page: String(JOBS_PER_PAGE),
          page: String(number),
        }),
      ),
    );

  const first = await page(1);
  const last = Math.min(
    MAX_JOB_PAGES,
    Math.ceil(first.total_count / JOBS_PER_PAGE),
  );
  const more = Array.from({ length: Math.max(0, last - 1) }, (_, i) =>
    page(i + 2),
  );
  const answers = [first, ...(await Promise.all(more))];
  const jobs = [
    ...new Map(answers.flatMap((a) => a.jobs).map((j) => [j.id, j])).values(),
  ];
  const counted = Math.max(...answers.map((answer) => answer.total_count));
  return { jobs, leftOut: counted > jobs.length };
}

const hasFailed = (item: { conclusion?: string | null | undefined }) =>
  FAILED_CONCLUSIONS.has(item.conclusion ?? '');

function toFailedJob(job: RunJobAnswer): FailedJob {
  return {
    id: job.id,
    name: cleanName(job.name),
    failedStep: cleanName(job.steps?.find(hasFailed)?.name),
  };
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new GithubRequestError('unexpected-runs');
  return result.data;
}

function newest(runs: RunAnswer[]): RunAnswer[] {
  return [...new Map(runs.map((run) => [run.id, run])).values()]
    .sort(
      (a, b) =>
        Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id,
    )
    .slice(0, RUNS_KEPT);
}

// Redacted first and cut after, so a secret cut in half is never left behind (GR-001).
// A login that is part of a name stays: FR-004 asks for the name.
function cleanName(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  const clean = redact(text).text;
  if (clean.length <= MAX_NAME_CHARS) return clean;
  return `${sliceWhole(clean, MAX_NAME_CHARS - 1)}…`;
}
