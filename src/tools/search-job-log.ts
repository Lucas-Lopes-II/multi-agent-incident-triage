import { z } from 'zod';
import { defineTool } from '../mcp/gate.ts';
import { FORMAT_VERSION } from '../mcp/result.ts';
import { MAX_SEARCH_TEXT_CHARS, searchLog } from '../job-log/search.ts';
import { removeHiddenCharacters } from '../redaction/redact.ts';

// Strict, so a name that the schema does not have is refused and not dropped (FR-003).
// Zod's max counts Unicode code points, as JSON Schema does, and it counts the text as it was
// typed. The cleaning comes after, and a text with nothing left is refused: "0 matches" would
// read as "not in the log". JSON Schema can't say that last part (FR-006).
const inputSchema = z.strictObject({
  repository: z.string().min(1).max(200),
  jobId: z.number().int().positive(),
  text: z
    .string()
    .min(1)
    .max(MAX_SEARCH_TEXT_CHARS)
    .transform(removeHiddenCharacters)
    .refine((cleaned) => cleaned.length > 0),
});

const resultSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  repository: z.string(),
  jobId: z.number(),
  totalMatches: z.number(),
  omittedMatches: z.number(),
  matchingLines: z.array(z.number()),
  untrusted: z.object({
    lines: z.array(z.object({ line: z.number(), text: z.string() })),
  }),
});

/** FR-006: the lines of a job's log that contain a text, from the session's redacted log. */
export const searchJobLog = defineTool({
  name: 'search_job_log',
  inputSchema,
  resultSchema,
  async run({ jobId, text }, { session, repository }) {
    const log = await session.logs.get(repository, jobId);
    const { lines, matchingLines, totalMatches, omittedMatches } = searchLog(
      log,
      text,
    );
    return {
      formatVersion: FORMAT_VERSION,
      repository,
      jobId,
      totalMatches,
      omittedMatches,
      matchingLines,
      untrusted: { lines },
    };
  },
});
