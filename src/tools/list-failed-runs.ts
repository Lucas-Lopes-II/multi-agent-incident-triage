import { z } from 'zod';
import { readFailedRuns } from '../github/failed-runs.ts';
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

// The ids, the commit, the time and `jobsLeftOut` are the tool's own facts: their format is
// checked, or the tool wrote them. GitHub's text, the event included, sits under `untrusted`,
// next to the facts that it belongs to (FR-009).
const resultSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  repository: z.string(),
  runs: z.array(
    z.object({
      id: z.number(),
      commit: z.string(),
      time: z.string(),
      jobsLeftOut: z.boolean(),
      untrusted: z.object({ workflow: Name, branch: Name, event: Name }),
      failedJobs: z.array(
        z.object({
          id: z.number(),
          untrusted: z.object({ name: Name, failedStep: Name }),
        }),
      ),
    }),
  ),
});

/** FR-004: the 10 newest runs that failed or timed out, with their failed jobs. */
export const listFailedRuns = defineTool({
  name: 'list_failed_runs',
  inputSchema,
  resultSchema,
  async run({ branch }, { session, repository }) {
    const [owner = '', name = ''] = repository.split('/');
    const runs = await readFailedRuns(session.github, [owner, name], {
      branch,
    });
    return {
      formatVersion: FORMAT_VERSION,
      repository,
      runs: runs.map((run) => ({
        id: run.id,
        commit: run.commit,
        time: run.time,
        jobsLeftOut: run.jobsLeftOut,
        untrusted: {
          workflow: run.workflow,
          branch: run.branch,
          event: run.event,
        },
        failedJobs: run.jobs.map((job) => ({
          id: job.id,
          untrusted: { name: job.name, failedStep: job.failedStep },
        })),
      })),
    };
  },
});
