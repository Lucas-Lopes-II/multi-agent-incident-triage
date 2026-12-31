import { z } from 'zod';
import { defineTool } from '../mcp/gate.ts';
import { FORMAT_VERSION } from '../mcp/result.ts';
import { readPage } from '../job-log/page.ts';

// Strict, so a name that the schema does not have (`start_line`) is refused and not dropped,
// which would give the model the last page when it asked for another (FR-003).
const inputSchema = z.strictObject({
  repository: z.string().min(1).max(200),
  jobId: z.number().int().positive(),
  startLine: z.number().int().positive().optional(),
});

const resultSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  repository: z.string(),
  jobId: z.number(),
  totalLines: z.number(),
  previousPageStart: z.number().nullable(),
  nextPageStart: z.number().nullable(),
  untrusted: z.object({
    lines: z.array(z.object({ line: z.number(), text: z.string() })),
  }),
});

/** FR-005: one page of a job's log, from the session's cache of redacted logs. */
export const readJobLog = defineTool({
  name: 'read_job_log',
  inputSchema,
  resultSchema,
  async run({ jobId, startLine }, { session, repository }) {
    const log = await session.logs.get(repository, jobId);
    const { lines, ...facts } = readPage(
      log,
      startLine === undefined ? {} : { start: startLine },
    );
    return {
      formatVersion: FORMAT_VERSION,
      repository,
      jobId,
      ...facts,
      untrusted: { lines },
    };
  },
});
