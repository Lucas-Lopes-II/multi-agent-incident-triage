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
