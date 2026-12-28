import { z } from 'zod';
import { readFailedRuns, type FailedRun } from '../github/failed-runs.ts';
import { jsonArrayChars, MAX_RESULT_CHARS } from '../job-log/page.ts';
import { defineTool } from '../mcp/gate.ts';
import { FORMAT_VERSION } from '../mcp/result.ts';

// GitHub refuses a ref over 255 bytes, so a real branch always fits, and an empty one is a
// mistake, not a request for every branch (FR-004).
const MAX_BRANCH_CHARS = 255;

// Strict, so a misspelled `branch` is refused and not dropped, which would list every branch
// (FR-003).
const inputSchema = z.strictObject({
  repository: z.string().min(1).max(200),
  branch: z.string().min(1).max(MAX_BRANCH_CHARS).optional(),
});

// A name that GitHub doesn't give is null, such as the workflow of one that an organization
// requires.
const Name = z.string().nullable();

// The ids, the commit, the time and every true or false are the tool's own facts: their format is
// checked, or the tool wrote them. GitHub's text, the event included, sits under `untrusted`, next
// to the facts that it belongs to (FR-009).
const ListedJob = z.object({
  id: z.number(),
  untrusted: z.object({ name: Name, failedStep: Name }),
});

const ListedRun = z.object({
  id: z.number(),
  commit: z.string(),
  time: z.string(),
  fromFork: z.boolean(),
  jobsLeftOut: z.boolean(),
  untrusted: z.object({ workflow: Name, branch: Name, event: Name }),
  failedJobs: z.array(ListedJob),
});

const resultSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  repository: z.string(),
  runsLeftOut: z.boolean(),
  runsMayBeMissing: z.boolean(),
  runs: z.array(ListedRun),
});

type ListedJob = z.infer<typeof ListedJob>;
type ListedRun = z.infer<typeof ListedRun>;
type ListResult = z.infer<typeof resultSchema>;
/** What the result says about the whole list. */
type ListFacts = Omit<ListResult, 'runs'>;

const jsonChars = (value: unknown) => JSON.stringify(value).length;

// Sizes are taken with an empty list, less its "[]", which `jsonArrayChars` counts again.
const EMPTY_LIST_CHARS = 2;

/** A run says that jobs were left out when GitHub's pages missed some, or the size limit did. */
const saysJobsLeftOut = (run: ListedRun, kept: number) =>
  run.jobsLeftOut || kept < run.failedJobs.length;

/** What one run takes in the result's JSON, for each number of its first failed jobs. */
function measureRun(run: ListedRun) {
  const bare = (kept: number) =>
    jsonChars({
      ...run,
      jobsLeftOut: saysJobsLeftOut(run, kept),
      failedJobs: [],
    }) - EMPTY_LIST_CHARS;
  const [whole, cut] = [bare(run.failedJobs.length), bare(0)];
  const firstJobsChars = [0];
  for (const job of run.failedJobs) {
    firstJobsChars.push((firstJobsChars.at(-1) ?? 0) + jsonChars(job));
  }
  return (kept: number) =>
    (kept < run.failedJobs.length ? cut : whole) +
    jsonArrayChars(firstJobsChars[kept] ?? 0, kept);
}

/**
 * The result with these runs, if it fits with some of their failed jobs, or with none (FR-004).
 * The last failed job of the run that keeps the most goes first, the oldest run on a tie, until
 * the JSON that the gate counts fits (NFR-003). Sizes are added up, so no JSON is written again
 * for each job that is left out.
 */
function fitJobs(facts: ListFacts, runs: ListedRun[]): ListResult | undefined {
  const frame = jsonChars({ ...facts, runs: [] }) - EMPTY_LIST_CHARS;
  const runChars = runs.map(measureRun);
  const chars = (kept: number[]) =>
    frame +
    jsonArrayChars(
      kept.reduce((sum, count, i) => sum + (runChars[i]?.(count) ?? 0), 0),
      runs.length,
    );

  if (chars(runs.map(() => 0)) > MAX_RESULT_CHARS) return undefined;
  const kept = runs.map((run) => run.failedJobs.length);
  while (chars(kept) > MAX_RESULT_CHARS) {
    // Runs come newest first, so the last one with the most is the oldest.
    const most = kept.lastIndexOf(Math.max(...kept));
    kept[most] = (kept[most] ?? 0) - 1;
  }
  return {
    ...facts,
    runs: runs.map((run, i) => {
      const count = kept[i] ?? 0;
      return {
        ...run,
        jobsLeftOut: saysJobsLeftOut(run, count),
        failedJobs: run.failedJobs.slice(0, count),
      };
    }),
  };
}

/**
 * Every run, with fewer failed jobs if needed. Only when the runs don't fit with no jobs at all
 * are the oldest runs left out, and the runs that are kept get their failed jobs back, with the
 * same cut (FR-004).
 */
function fitSizeLimit(
  repository: string,
  runs: ListedRun[],
  runsMayBeMissing: boolean,
): ListResult {
  const facts = (count: number): ListFacts => ({
    formatVersion: FORMAT_VERSION,
    repository,
    runsLeftOut: count < runs.length,
    runsMayBeMissing,
  });
  for (let count = runs.length; count > 0; count--) {
    const fitted = fitJobs(facts(count), runs.slice(0, count));
    if (fitted) return fitted;
  }
  return { ...facts(0), runs: [] };
}

function toListedRun(run: FailedRun): ListedRun {
  return {
    id: run.id,
    commit: run.commit,
    time: run.time,
    fromFork: run.fromFork,
    jobsLeftOut: run.jobsLeftOut,
    untrusted: { workflow: run.workflow, branch: run.branch, event: run.event },
    failedJobs: run.jobs.map((job): ListedJob => ({
      id: job.id,
      untrusted: { name: job.name, failedStep: job.failedStep },
    })),
  };
}

/** FR-004: the 10 newest runs that failed or timed out, with their failed jobs. */
export const listFailedRuns = defineTool({
  name: 'list_failed_runs',
  inputSchema,
  resultSchema,
  async run({ branch }, { session, repository }) {
    const [owner = '', name = ''] = repository.split('/');
    const { runs, mayBeMissing } = await readFailedRuns(
      session.github,
      [owner, name],
      { branch },
    );
    return fitSizeLimit(repository, runs.map(toListedRun), mayBeMissing);
  },
});
