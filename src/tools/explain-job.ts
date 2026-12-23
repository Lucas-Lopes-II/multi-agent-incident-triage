import { z } from 'zod';
import { explainRedactedLog } from '../explain.ts';
import { defineTool, type ToolContext } from '../mcp/gate.ts';
import { FORMAT_VERSION, ToolError } from '../mcp/result.ts';
import type { ModelClient } from '../model/client.ts';
import {
  ContextNotes,
  Findings,
  REPORT_FORMAT_VERSION,
  type Report,
} from '../report/schema.ts';

/** NFR-002: the most explanations that call the model in one session. */
export const MAX_EXPLANATIONS = 5;

// FR-010: our own words. An error of spec 001's pipeline can quote the model's API, so its
// message never reaches the caller.
const LIMIT_REACHED = {
  code: 'explanation-limit-reached',
  message: `This session has made, or is still running, ${String(MAX_EXPLANATIONS)} explanations, the most it may make. A job already explained still answers, at no cost. For another job, use read_job_log or search_job_log, which are free. If one is still running, asking later can work.`,
};
const FAILED = {
  code: 'explanation-failed',
  message: `The model gave no valid answer, so no report was made. This try counted toward the ${String(MAX_EXPLANATIONS)} explanations of this session. Asking again tries again, and counts again.`,
};

// Strict, so a name that the schema does not have is refused and not dropped (FR-003).
const inputSchema = z.strictObject({
  repository: z.string().min(1).max(200),
  jobId: z.number().int().positive(),
});

// Everything that the model chose is untrusted, even the checked values (FR-009).
const resultSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  repository: z.string(),
  jobId: z.number(),
  reportFormatVersion: z.literal(REPORT_FORMAT_VERSION),
  contextNotes: ContextNotes,
  untrusted: Findings,
});

/**
 * Loads the log and runs spec 001's pipeline, in a place that the caller has taken. The place
 * is given back only when the model was surely never called. If the pipeline throws, as when a
 * log write fails after a paid call, it stays taken (NFR-002). The cost goes to the record as
 * soon as the pipeline returns, before anything can throw.
 */
async function explain(
  model: ModelClient,
  { session, repository, log, addCost }: ToolContext,
  jobId: number,
): Promise<Report> {
  const redacted = await session.logs
    .get(repository, jobId)
    .catch((error: unknown) => {
      session.explanations.held -= 1;
      throw error;
    });
  const outcome = await explainRedactedLog(redacted, { model, logger: log });
  addCost(outcome.spent.costUsd);
  if (outcome.ok) return outcome.report;
  if (outcome.spent.modelCalls > 0) throw new ToolError(FAILED);
  session.explanations.held -= 1;
  throw new Error('The explanation stopped before the model was called.', {
    cause: outcome.error,
  });
}

/**
 * The kept report of the job, or the one being made, which a second call shares at no cost.
 * Only then is the limit checked, so a job already explained still answers once it is reached
 * (NFR-002). A failed explanation is dropped, so asking again is a new try.
 */
function reportOf(
  model: ModelClient,
  context: ToolContext,
  jobId: number,
): Promise<Report> {
  const { explanations } = context.session;
  // The repository is spelled as the settings spell it, so each job has one key.
  const key = `${context.repository}#${String(jobId)}`;
  const kept = explanations.reports.get(key);
  if (kept !== undefined) return kept;
  // Checked, taken and kept with no wait in between, so two calls can't both take the last
  // place, and before the log is loaded, so a refused call sends nothing to GitHub.
  if (explanations.held >= MAX_EXPLANATIONS) {
    throw new ToolError(LIMIT_REACHED);
  }
  explanations.held += 1;
  const started = explain(model, context, jobId).catch((error: unknown) => {
    explanations.reports.delete(key);
    throw error;
  });
  explanations.reports.set(key, started);
  return started;
}

/** FR-007: spec 001's report for a job's log, at most five per session (NFR-002). */
export function createExplainJob(model: ModelClient) {
  return defineTool({
    name: 'explain_job',
    inputSchema,
    resultSchema,
    recordsCost: true,
    async run({ jobId }, context) {
      const { formatVersion, contextNotes, ...findings } = await reportOf(
        model,
        context,
        jobId,
      );
      return {
        formatVersion: FORMAT_VERSION,
        repository: context.repository,
        jobId,
        reportFormatVersion: formatVersion,
        contextNotes,
        untrusted: findings,
      };
    },
  });
}
