import { selectContext, type LineRange } from './context/select.ts';
import type { RunLogger } from './logging/logger.ts';
import {
  ModelCallError,
  type ModelClient,
  type ModelRequest,
  type ModelUsage,
} from './model/client.ts';
import { PROMPT_VERSION, buildRequest, loadPrompt } from './model/request.ts';
import { redactLog, type RedactedLog } from './redaction/redact.ts';
import { InvalidAnswerError, assembleReport } from './report/assemble.ts';
import { lowerCaseFixedValues } from './report/letter-case.ts';
import { ModelAnswer, type Report } from './report/schema.ts';

/** The first try and one retry: never more than two model calls per log (NFR-003). */
export const MAX_MODEL_CALLS = 2;

/** The most one log may cost (NFR-002). */
export const MAX_COST_USD = 0.1;

/** The run ended without a report. There is never a partial one (FR-009). */
export class NoReportError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = 'NoReportError';
  }
}

export type ExplainOptions = {
  model: ModelClient;
  logger: RunLogger;
};

export type Spent = { modelCalls: number; costUsd: number };

type Facts = {
  redactedLog: string;
  linesSeen: LineRange[];
  redacted: Partial<Record<string, number>>;
};

type Attempt =
  | { ok: true; report: Report; usage: ModelUsage }
  | {
      ok: false;
      outcome: 'invalid-answer' | ModelCallError['problem'];
      retryable: boolean;
      usage: ModelUsage | undefined;
      error: Error;
    };

/** Turns the text of one job log into a report, or throws: redact, select, call, check. */
export async function explainLog(
  log: string,
  options: ExplainOptions,
): Promise<Report> {
  const outcome = await run(() => redactLog(log), options);
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.report;
}

/** How a run ended. The cost is there for a failed run too, because the calls were paid. */
export type ExplainOutcome =
  | { ok: true; report: Report; spent: Spent }
  | { ok: false; error: unknown; spent: Spent };

/**
 * The second entrance of the pipeline, for a log that is already redacted: the report keeps
 * the counts that `redactLog` found, which redacting twice would lose. It never throws; a run
 * that ends without a report comes back as `ok: false`, with what it spent.
 */
export function explainRedactedLog(
  log: RedactedLog,
  options: ExplainOptions,
): Promise<ExplainOutcome> {
  return run(() => log, options);
}

async function run(
  source: () => RedactedLog,
  { model, logger }: ExplainOptions,
): Promise<ExplainOutcome> {
  const startedAt = performance.now();
  const spent: Spent = { modelCalls: 0, costUsd: 0 };
  logger.info('run.started', {
    model: model.model,
    promptVersion: PROMPT_VERSION,
  });

  try {
    const report = await explainRedacted(source(), model, logger, spent);
    logger.info('run.finished', {
      outcome: report.status,
      ...spent,
      durationMs: since(startedAt),
    });
    return { ok: true, report, spent };
  } catch (error) {
    logger.error('run.finished', {
      outcome: 'no report',
      error: error instanceof Error ? error.name : 'unknown',
      ...spent,
      durationMs: since(startedAt),
    });
    return { ok: false, error, spent };
  }
}

/**
 * What `explainLog` would send for this log, without calling the model (FR-012). Both use
 * the same steps, so the preview can't differ from what a run sends.
 */
export async function previewRequest(
  log: string,
  { logger }: { logger: RunLogger },
): Promise<ModelRequest> {
  const { request } = await prepare(redactLog(log), logger);
  return request;
}

async function explainRedacted(
  log: RedactedLog,
  model: ModelClient,
  logger: RunLogger,
  spent: Spent,
): Promise<Report> {
  const { request, facts } = await prepare(log, logger);

  for (let attempt = 1; ; attempt += 1) {
    const callStartedAt = performance.now();
    // Counted before the call: a client that throws something unexpected was still asked.
    spent.modelCalls = attempt;
    const result = await tryOnce(model, request, facts, spent);
    logger[result.ok ? 'info' : 'warn']('model.call.finished', {
      model: model.model,
      attempt,
      outcome: result.ok ? 'valid-answer' : result.outcome,
      ...result.usage,
      durationMs: since(callStartedAt),
    });

    if (result.ok) {
      return result.report;
    }
    if (!result.retryable) {
      throw result.error;
    }
    if (attempt === MAX_MODEL_CALLS) {
      throw new NoReportError(
        `The model gave no valid answer in ${String(MAX_MODEL_CALLS)} tries, so no report ` +
          `was made. The last try: ${result.error.message}`,
        { cause: result.error },
      );
    }
    // A retry sends the same request, so it costs about what this try did.
    if (spent.costUsd + (result.usage?.costUsd ?? 0) > MAX_COST_USD) {
      throw new NoReportError(
        `The model gave no valid answer, and another try could take this log over ` +
          `US$${MAX_COST_USD.toFixed(2)}, so no report was made. This try: ${result.error.message}`,
        { cause: result.error },
      );
    }
  }
}

/** Selects the context and builds the request, with the facts to check the answer. */
async function prepare(
  log: RedactedLog,
  logger: RunLogger,
): Promise<{ request: ModelRequest; facts: Facts }> {
  // Nothing below ever sees the original log: its type says it is redacted already
  // (GR-001, GR-004). A redaction error ended the run before anything was sent (GR-003).
  const { text: redactedLog, counts: redacted } = log;
  logger.info('log.redacted', { redacted });

  const context = selectContext(redactedLog);
  logger.info('context.selected', {
    totalLines: context.totalLines,
    linesSent: context.linesSeen.reduce(
      (count, { from, to }) => count + to - from + 1,
      0,
    ),
    charsSent: context.text.length,
  });

  return {
    request: buildRequest(await loadPrompt(), context),
    facts: { redactedLog, linesSeen: context.linesSeen, redacted },
  };
}

/**
 * One model call, checked. Any other error is a bug, so it is thrown instead of retried. The
 * cost is added to `spent` as soon as the model answers, so a bug while checking the answer
 * can't lose a paid call (GR-007 of spec 002).
 */
async function tryOnce(
  model: ModelClient,
  request: ModelRequest,
  facts: Facts,
  spent: Spent,
): Promise<Attempt> {
  let reply;
  try {
    reply = await model.explain(request);
  } catch (error) {
    if (!(error instanceof ModelCallError)) {
      throw error;
    }
    const { problem: outcome, retryable, usage } = error;
    spent.costUsd += usage?.costUsd ?? 0;
    return { ok: false, outcome, retryable, usage, error };
  }
  spent.costUsd += reply.usage.costUsd;

  const invalid = (error: Error): Attempt => ({
    ok: false,
    outcome: 'invalid-answer',
    retryable: true,
    usage: reply.usage,
    error,
  });

  const answer = ModelAnswer.safeParse(lowerCaseFixedValues(reply.answer));
  if (!answer.success) {
    // Zod's message can quote the answer, which is untrusted: a fixed message instead.
    return invalid(
      new InvalidAnswerError('The answer does not match the report schema.'),
    );
  }

  try {
    const report = assembleReport({ answer: answer.data, ...facts });
    return { ok: true, report, usage: reply.usage };
  } catch (error) {
    if (!(error instanceof InvalidAnswerError)) {
      throw error;
    }
    return invalid(error);
  }
}

function since(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}
