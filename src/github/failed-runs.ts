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
import { GithubRequestError, type GithubClient } from './client.ts';

const RUNS_KEPT = 10;
const JOBS_PER_PAGE = 25;
const MAX_JOB_PAGES = 4;
const MAX_NAME_CHARS = 200;
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out']);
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
  jobs: FailedJob[];
  jobsLeftOut: boolean;
};

/**
 * The 10 newest runs that failed or timed out (FR-004). One request that fails fails the whole
 * call, with no partial list and no retry; a workflow that answers 404 gives a null name.
 */
export async function readFailedRuns(
  client: GithubClient,
  [owner, name]: readonly [owner: string, name: string],
  { branch }: { branch?: string | undefined },
): Promise<FailedRun[]> {
  const base = ['repos', owner, name, 'actions'];

  const lists = await Promise.all(
    ['failure', 'timed_out'].map(
      async (status) =>
        parse(
          RunsAnswer,
          await client.get([...base, 'runs'], {
            status,
            per_page: String(RUNS_KEPT),
            ...(branch === undefined ? {} : { branch }),
          }),
        ).workflow_runs,
    ),
  );
  const runs = newest(lists.flat());

  // A run's own `name` can hold a login or a commit message, so the name comes from the workflow.
  const workflowNames = new Map(
    [...new Set(runs.map((run) => run.workflow_id))].map((id) => [
      id,
      client.get([...base, 'workflows', String(id)]).then(
        (body) => cleanName(parse(WorkflowAnswer, body).name),
        (error: unknown) => {
          // A workflow that an organization requires lives in another repository: GitHub answers
          // 404 and has no safe source for its name. The run's own `name` is never one (GR-006).
          if (
            error instanceof GithubRequestError &&
            error.failure === 'not-found'
          ) {
            return null;
          }
          throw error;
        },
      ),
    ]),
  );

  return await Promise.all(
    runs.map(async (run) => {
      const [workflow, { jobs, leftOut }] = await Promise.all([
        workflowNames.get(run.workflow_id),
        readJobs(client, base, run.id),
      ]);
      return {
        id: run.id,
        workflow: workflow ?? null,
        branch: cleanName(run.head_branch),
        commit: run.head_sha.slice(0, SHORT_COMMIT_CHARS).toLowerCase(),
        event: cleanName(run.event),
        time: run.created_at,
        jobs: jobs.filter(hasFailed).map(toFailedJob),
        jobsLeftOut: leftOut,
      };
    }),
  );
}

/**
 * Pages of 25, at most 4. A run says that jobs were left out when the pages hold fewer different
 * jobs than the largest count that any of them gave: a run with over 100 jobs, or jobs that were
 * added or run again between two requests. A repeated job is listed once, so it cannot hide a
 * missing one.
 */
async function readJobs(client: GithubClient, base: string[], runId: number) {
  const page = async (number: number) =>
    parse(
      RunJobsAnswer,
      await client.get([...base, 'runs', String(runId), 'jobs'], {
        per_page: String(JOBS_PER_PAGE),
        page: String(number),
      }),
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
