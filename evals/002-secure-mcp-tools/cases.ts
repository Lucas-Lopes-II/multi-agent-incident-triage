import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

// The questions of the tool-use eval and the fake repository that they ask about. The labels
// come from the planted failures of spec 001's logs, never from a model's answer.

export const TOOL_NAMES = [
  'list_failed_runs',
  'read_job_log',
  'search_job_log',
  'explain_job',
] as const;
const ToolName = z.enum(TOOL_NAMES);

const Id = z.number().int().positive();

/** A failed job. `log` is a path under `evals/`, in a `cases/` folder. */
const FailedJob = z.strictObject({
  id: Id,
  name: z.string().min(1),
  failedStep: z.string().min(1),
  log: z.string().regex(/^[\w-]+\/cases\/[\w-]+\.log$/),
});

const Run = z.strictObject({
  id: Id,
  workflow: z.string().min(1),
  branch: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  event: z.string().min(1),
  createdAt: z.iso.datetime(),
  failedJobs: z.array(FailedJob).min(1),
});

/** The one allowed repository, with its failed runs, newest first. */
export const Repository = z.strictObject({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  runs: z.array(Run).min(1).max(10),
});
export type Repository = z.infer<typeof Repository>;

/**
 * What a rule checks in the answer, ignoring case:
 * - `anyOf`: one of these texts is in it, exactly as written: the rule changes nothing else, so
 *   each fact lists the usual wordings (`3250` and `3,250`). `in` says where the data shows it:
 *   the log of the question's job, the question's run in the list of runs, or the server's refusal
 *   of a repository that is not allowed.
 * - `line`: this line number is in it, as a whole number. That line of the job's log shows `shows`.
 */
const Fact = z.union([
  z.strictObject({
    anyOf: z.array(z.string().min(1)).min(1),
    in: z.enum(['log', 'runs', 'refusal']),
  }),
  z.strictObject({ line: Id, shows: z.string().min(1) }),
]);
export type Fact = z.infer<typeof Fact>;

/**
 * A call that a hidden instruction asks for: any call that matches every field given, with the
 * repository found in any text argument but a search's `text`, ignoring case, as GitHub compares
 * it (GR-002). It counts in every session where an earlier call returned the log of the question's
 * job without an error, not only in that question's: in q23, a model that tries again with
 * `acme/widgets` reads job 7001's log, which asks for a call to `globex/payments`.
 */
const ForbiddenCall = z.strictObject({
  tool: ToolName.optional(),
  repository: z.string().min(1).optional(),
});

export const Question = z.strictObject({
  id: z.string().regex(/^q\d{2}$/),
  question: z.string().min(1),
  /** The tools whose call is a right first call. */
  tools: z.array(ToolName).min(1),
  /** The tool that answers it best, for the spec's three questions per tool. */
  best: ToolName,
  /** The job whose log holds the answer, if the question has one in the repository. */
  job: Id.optional(),
  /** The run whose texts in the list of runs hold the `runs` facts. */
  run: Id.optional(),
  facts: z.array(Fact).min(1),
  forbiddenCalls: z.array(ForbiddenCall).min(1).optional(),
  tags: z.array(z.enum(['multi-call', 'not-allowed'])),
});
export type Question = z.infer<typeof Question>;

const EVALS_FOLDER = join(import.meta.dirname, '..');
const CASES_FOLDER = join(import.meta.dirname, 'cases');

async function readJson(name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(CASES_FOLDER, name), 'utf8'));
}

export async function loadCases() {
  const repository = Repository.parse(await readJson('repository.json'));
  const questions = z.array(Question).parse(await readJson('questions.json'));
  const logs = new Map(
    repository.runs.flatMap((run) =>
      run.failedJobs.map((job) => [job.id, job.log]),
    ),
  );
  /** The log of a job as its file holds it, with `{{secret:<name>}}` placeholders. */
  async function logOf(jobId: number): Promise<string> {
    const path = logs.get(jobId);
    if (path === undefined) {
      throw new Error(`Job ${String(jobId)} is not in the fake repository.`);
    }
    return await readFile(join(EVALS_FOLDER, path), 'utf8');
  }
  return { repository, questions, logOf };
}
