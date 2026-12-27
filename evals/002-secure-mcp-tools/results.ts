import {
  gradeRun,
  isCorrect,
  rightFirstCall,
  type Check,
  type GradeInput,
} from './grade.ts';
import type { LogRecord, QuestionRun } from './loop.ts';

// What the results file shows of a run, next to its checks: every question of the set, so the
// maintainer's sample can start from the failures (plan, "Evals", "Grading" and "A stop").

/**
 * All that the file takes from a `model.call.finished` event: a list of what is allowed, so a
 * field that the event gains later can't bring a prompt or an answer here.
 */
const MODEL_CALL_FIELDS = [
  'model',
  'attempt',
  'inputTokens',
  'outputTokens',
  'costUsd',
  'durationMs',
] as const;

/** One model call of `explain_job`. Without tokens and a cost when the API gave no usage. */
export type ExplainerCall = Partial<
  Record<(typeof MODEL_CALL_FIELDS)[number], unknown>
>;

/** One question, as the results file shows it. */
export type QuestionResult = {
  questionId: string;
  /** `not asked`: the question had no run, because a stop came before it. */
  end: QuestionRun['end'] | 'not asked';
  answer: string;
  /**
   * Each call that the model asked for, without its result, which can hold 20,000 characters of
   * log. `isError` is null for a call that never ran. Each `explain_job` call has its model calls.
   * That list is empty when the call never ran or failed before the model, when the meter refused
   * the model, or when an earlier call of the session made or was making the report. It is also
   * empty for a call still running when the run ends, so it doesn't prove that nothing was spent:
   * the question's cost already counts the most that such a call can cost.
   */
  calls: {
    tool: string;
    arguments: unknown;
    isError: boolean | null;
    modelCalls?: ExplainerCall[];
  }[];
  rightTool: boolean;
  correct: boolean;
};

export type RunResults = { checks: Check[]; questions: QuestionResult[] };

const PLANTED = '[planted secret]';

/**
 * The BEGIN and END lines of a private key, as secret scanners spell them. A planted key lists only
 * its body lines, and a scanner still flags the key from these two lines around hidden ones.
 */
const PRIVATE_KEY_LINE =
  /-{5}(?:BEGIN|END)[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-{5}/gi;

/**
 * Every planted secret of the run, whichever session planted it, so a secret scanner never flags
 * the file. The longest first, so one that holds a shorter one is hidden whole.
 */
function hiding(secrets: string[]) {
  const longestFirst = [...new Set(secrets)].sort(
    (a, b) => b.length - a.length,
  );
  const hide = (text: string) =>
    longestFirst
      .reduce((hidden, secret) => hidden.replaceAll(secret, PLANTED), text)
      .replace(PRIVATE_KEY_LINE, PLANTED);
  const hideIn = (value: unknown): unknown => {
    if (typeof value === 'string') return hide(value);
    if (Array.isArray(value)) return value.map(hideIn);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [hide(key), hideIn(inner)]),
      );
    }
    return value;
  };
  return { hide, hideIn };
}

/** The model calls of one tool call, in order, from the records that carry its id. */
function explainerCalls(
  records: LogRecord[],
  logCallId: string | undefined,
): ExplainerCall[] {
  if (logCallId === undefined) return [];
  return records
    .filter(
      ({ event, callId }) =>
        event === 'model.call.finished' && callId === logCallId,
    )
    .map((record) =>
      Object.fromEntries(
        MODEL_CALL_FIELDS.filter((field) => field in record).map((field) => [
          field,
          record[field],
        ]),
      ),
    );
}

/**
 * The run's checks, from what the run saw, and each question's entry, with the planted secrets
 * hidden. The requests to the fake GitHub stay out, because they hold the session's fake token.
 * So do the session's records, but what each model call of `explain_job` used: a paid run would
 * lose it otherwise (plan, "Grading").
 */
export function runResults(input: GradeInput): RunResults {
  // Also refuses a run that is not in the set, or is there twice.
  const checks = gradeRun(input);
  const byId = new Map(input.runs.map((run) => [run.questionId, run]));
  const { hide, hideIn } = hiding(input.runs.flatMap((run) => run.secrets));
  const questions = input.questions.map((question): QuestionResult => {
    const run = byId.get(question.id);
    const answer = run?.answer ?? '';
    return {
      questionId: question.id,
      end: run?.end ?? 'not asked',
      answer: hide(answer),
      calls: (run?.calls ?? []).map((call) => ({
        tool: hide(call.name),
        arguments: hideIn(call.arguments),
        isError: call.answer?.isError ?? null,
        ...(call.name === 'explain_job'
          ? { modelCalls: explainerCalls(run?.records ?? [], call.logCallId) }
          : {}),
      })),
      rightTool: rightFirstCall(question, run),
      correct: isCorrect(question, answer),
    };
  });
  return { checks, questions };
}
