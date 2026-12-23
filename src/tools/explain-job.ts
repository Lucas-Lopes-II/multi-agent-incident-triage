import { z } from 'zod';
import {
  MAX_LINE_CHARS,
  keepStart,
  stripTimestamp,
} from '../context/select.ts';
import { explainRedactedLog, type ExplainOptions } from '../explain.ts';
import { MAX_RESULT_CHARS } from '../job-log/page.ts';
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

type ExplainResult = z.output<typeof resultSchema>;

/** The result of a report, with everything that the model chose under `untrusted` (FR-009). */
function toResult(
  report: Report,
  repository: string,
  jobId: number,
): ExplainResult {
  const { formatVersion, contextNotes, ...findings } = report;
  return {
    formatVersion: FORMAT_VERSION,
    repository,
    jobId,
    reportFormatVersion: formatVersion,
    contextNotes,
    untrusted: findings,
  };
}

/**
 * A free text of the report, whole, and the most characters that it keeps before any cut for
 * size. An evidence line is whole as in the log, without its timestamp, so the note of a line
 * cut twice still counts every character missing from it.
 */
type FreeText = { whole: string; kind: 'line' | 'text'; max: number };

/**
 * The report with each free text in `untrusted` replaced. The status, the category and the
 * confidence come from fixed lists, so cutting them would break the report's schema.
 */
function mapFreeTexts(
  report: Report,
  replace: (text: FreeText) => string,
): Report {
  const text = (whole: string) =>
    replace({ whole, kind: 'text', max: Infinity });
  const steps = (nextSteps: readonly { action: string; reason: string }[]) =>
    nextSteps.map(({ action, reason }) => ({
      action: text(action),
      reason: text(reason),
    }));
  const summary = text(report.summary);
  if (report.status === 'no failure found') return { ...report, summary };
  if (report.status === 'could not determine') {
    return report.nextSteps === undefined
      ? { ...report, summary }
      : { ...report, summary, nextSteps: steps(report.nextSteps) };
  }
  return {
    ...report,
    summary,
    failedStep: text(report.failedStep),
    cause: text(report.cause),
    // FR-014, as on a page: spec 001 quotes the line whole, and one can pass the limit alone.
    evidence: report.evidence.map(({ line, text: logLine }) => ({
      line,
      text: replace({
        whole: stripTimestamp(logLine),
        kind: 'line',
        max: MAX_LINE_CHARS,
      }),
    })),
    nextSteps: steps(report.nextSteps),
  };
}

/** What a text takes in the result, escapes included, as the gate counts it (NFR-003). */
const jsonChars = (text: string) => JSON.stringify(text).length;

/** The longest cut of a text that takes at most `room` in the result, or its shortest one. */
function cutToRoom(text: FreeText, room: number): string {
  const first = keepStart(text.whole, text.max, text.kind);
  if (jsonChars(first) <= room) return first;
  // Below the whole text, every cut ends with a note, and one more character kept never takes
  // less room, so the room grows with what is kept and halving finds the longest cut.
  let [low, high] = [0, Math.min(text.max, text.whole.length - 1)];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonChars(keepStart(text.whole, middle, text.kind)) <= room) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return keepStart(text.whole, low, text.kind);
}

/**
 * FR-007: the report with its evidence lines cleaned, and, if its result is still too long,
 * every free text above one level cut down to it. The level is the highest that fits, so the
 * longest texts end at about the same size, and none loses more than it must. With every text
 * cut to its note, a report takes a few thousand characters, so a level always fits.
 */
function fitSizeLimit(
  report: Report,
  resultChars: (report: Report) => number,
): Report {
  const cleaned = mapFreeTexts(report, ({ whole, max, kind }) =>
    keepStart(whole, max, kind),
  );
  if (resultChars(cleaned) <= MAX_RESULT_CHARS) return cleaned;
  const atLevel = (room: number) =>
    mapFreeTexts(report, (text) => cutToRoom(text, room));
  // No text takes more room than the whole result.
  let [low, high] = [0, resultChars(cleaned)];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (resultChars(atLevel(middle)) <= MAX_RESULT_CHARS) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return atLevel(low);
}

/**
 * Loads the log and runs spec 001's pipeline, in a place that the caller has taken. The place
 * is given back only when the model was surely never called. If the pipeline throws, as when a
 * log write fails after a paid call, it stays taken (NFR-002). The cost goes to the record as
 * soon as the pipeline returns, before anything can throw.
 */
async function explain(
  explainer: Explainer,
  { session, repository, log, addCost }: ToolContext,
  jobId: number,
): Promise<Report> {
  const redacted = await session.logs
    .get(repository, jobId)
    .catch((error: unknown) => {
      session.explanations.held -= 1;
      throw error;
    });
  const outcome = await explainRedactedLog(redacted, {
    ...explainer,
    logger: log,
  });
  addCost(outcome.spent.costUsd);
  // Cut here, so the session keeps the cut report and a job always gets the same text.
  if (outcome.ok) {
    return fitSizeLimit(
      outcome.report,
      (report) => JSON.stringify(toResult(report, repository, jobId)).length,
    );
  }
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
  explainer: Explainer,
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
  const started = explain(explainer, context, jobId).catch((error: unknown) => {
    explanations.reports.delete(key);
    throw error;
  });
  explanations.reports.set(key, started);
  return started;
}

/** The model, and the wait before a retry, which tests replace so that they never sleep. */
type Explainer = Pick<ExplainOptions, 'model' | 'wait'>;

/** FR-007: spec 001's report for a job's log, at most five per session (NFR-002). */
export function createExplainJob(
  model: ModelClient,
  { wait }: Pick<ExplainOptions, 'wait'> = {},
) {
  return defineTool({
    name: 'explain_job',
    inputSchema,
    resultSchema,
    recordsCost: true,
    async run({ jobId }, context) {
      const report = await reportOf({ model, wait }, context, jobId);
      return toResult(report, context.repository, jobId);
    },
  });
}
