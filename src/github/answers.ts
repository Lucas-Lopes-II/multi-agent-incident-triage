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

// Only the id: a repository's name holds a login, which can be of a person with a fork (GR-006).
const RepositoryId = z.object({ id: Id });

// `name` can hold a login or a commit message (`run-name`): the name comes from the workflow.
export const RunAnswer = z.object({
  id: Id,
  workflow_id: Id,
  head_branch: z.string().nullish(),
  head_sha: z.string().regex(/^[0-9a-f]{7,64}$/i),
  event: z.string().nullish(),
  created_at: z.iso.datetime(),
  repository: RepositoryId,
  // GitHub gives null on some old runs of forks. A missing field is refused: read as a fork, it
  // would empty the list of every branch in silence.
  head_repository: RepositoryId.nullable(),
});

export type RunAnswer = z.infer<typeof RunAnswer>;

export const RunsAnswer = z.object({ workflow_runs: z.array(RunAnswer) });

const StepAnswer = z.object({
  name: z.string().nullish(),
  conclusion: z.string().nullish(),
});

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
