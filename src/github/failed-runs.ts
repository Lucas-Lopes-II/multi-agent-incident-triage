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
const SHORT_COMMIT_CHARS = 7;
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out']);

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
  /** True when the run has more jobs than the pages we read. */
  jobsLeftOut: boolean;
};

/** The 10 newest failed runs with their failed jobs (FR-004). One failed request fails the call. */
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
      client
        .get([...base, 'workflows', String(id)])
        .then((body) => cleanName(parse(WorkflowAnswer, body).name)),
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

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new GithubRequestError('unexpected-runs');
  return result.data;
}

function newest(runs: RunAnswer[]): RunAnswer[] {
  const unique = [...new Map(runs.map((run) => [run.id, run])).values()];
  return unique
    .sort(
      (a, b) =>
        Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id,
    )
    .slice(0, RUNS_KEPT);
}

async function readJobs(
  client: GithubClient,
  base: string[],
  runId: number,
): Promise<{ jobs: RunJobAnswer[]; leftOut: boolean }> {
  const page = async (number: number) =>
    parse(
      RunJobsAnswer,
      await client.get([...base, 'runs', String(runId), 'jobs'], {
        per_page: String(JOBS_PER_PAGE),
        page: String(number),
      }),
    );

  const first = await page(1);
  const pages = Math.min(
    MAX_JOB_PAGES,
    Math.ceil(first.total_count / JOBS_PER_PAGE),
  );
  const more = await Promise.all(
    Array.from({ length: Math.max(0, pages - 1) }, (_, index) =>
      page(index + 2),
    ),
  );
  const jobs = [first, ...more].flatMap((answer) => answer.jobs);
  return { jobs, leftOut: first.total_count > jobs.length };
}

const hasFailed = (item: { conclusion?: string | null | undefined }) =>
  FAILED_CONCLUSIONS.has(item.conclusion ?? '');

function toFailedJob(job: RunJobAnswer): FailedJob {
  const step = job.steps?.find(hasFailed);
  return {
    id: job.id,
    name: cleanName(job.name),
    failedStep: cleanName(step?.name),
  };
}

/**
 * Redacted first and cut after, so a secret cut in half is never left behind (GR-001). The mark
 * counts in the 200 characters. A login that is part of a name stays: FR-004 asks for the name.
 */
function cleanName(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  const clean = redact(text).text.replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_NAME_CHARS) return clean;
  return `${sliceWhole(clean, MAX_NAME_CHARS - 1)}…`;
}
