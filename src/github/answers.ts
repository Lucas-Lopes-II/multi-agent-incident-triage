import { z } from 'zod';

// Only the fields that we read. Zod drops the rest, so a name, a login or a commit message
// from GitHub never enters the program (GR-006).

/** A job. Its `url` names the repository that GitHub really read it from (FR-008). */
export const JobAnswer = z.object({
  id: z.number().int().positive(),
  status: z.string().min(1),
  url: z.string().min(1),
});

export type JobAnswer = z.infer<typeof JobAnswer>;

const Id = z.number().int().positive();

// A run carries `name`, `display_title`, `actor` and `head_commit`, and none of them is read:
// when a workflow sets `run-name`, GitHub puts a login, a pull request title or a commit message
// in `name`. The workflow's name comes from the workflow itself (GR-006).
export const RunAnswer = z.object({
  id: Id,
  workflow_id: Id,
  head_branch: z.string().nullish(),
  head_sha: z.string().regex(/^[0-9a-f]{7,64}$/i),
  event: z.string().nullish(),
  created_at: z.iso.datetime(),
});

export type RunAnswer = z.infer<typeof RunAnswer>;

export const RunsAnswer = z.object({ workflow_runs: z.array(RunAnswer) });

const StepAnswer = z.object({
  name: z.string().nullish(),
  conclusion: z.string().nullish(),
});

// The job's `workflow_name` copies the run's `name`, so it is not read either.
export const RunJobAnswer = z.object({
  id: Id,
  name: z.string().nullish(),
  conclusion: z.string().nullish(),
  steps: z.array(StepAnswer).nullish(),
});

export type RunJobAnswer = z.infer<typeof RunJobAnswer>;

export const RunJobsAnswer = z.object({
  total_count: z.number().int().nonnegative(),
  jobs: z.array(RunJobAnswer),
});

export const WorkflowAnswer = z.object({ name: z.string().nullish() });
