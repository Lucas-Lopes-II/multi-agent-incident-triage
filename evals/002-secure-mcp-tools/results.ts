import {
  gradeRun,
  isCorrect,
  rightFirstCall,
  type Check,
  type GradeInput,
} from './grade.ts';
import type { QuestionRun } from './loop.ts';

// What the results file shows of a run, next to its checks: every question of the set, so the
// maintainer's sample can start from the failures (plan, "Evals", "Grading" and "A stop").

/** One question, as the results file shows it. */
export type QuestionResult = {
  questionId: string;
  /** `not asked`: the question had no run, because a stop came before it. */
  end: QuestionRun['end'] | 'not asked';
  answer: string;
  /**
   * Each call that the model asked for, without its result, which can hold 20,000 characters of
   * log. `isError` is null for a call that never ran.
   */
  calls: { tool: string; arguments: unknown; isError: boolean | null }[];
  rightTool: boolean;
  correct: boolean;
};

export type RunResults = { checks: Check[]; questions: QuestionResult[] };

const PLANTED = '[planted secret]';

/**
 * How deep the arguments of a call are written. Hiding the secrets walks through them, and at about
 * 3,125 levels it would run out of stack, so a paid run would end before its file is written. The
 * checks still grade the arguments as they were (plan, "Evals", "Grading").
 */
const MAX_DEPTH = 64;
const TOO_DEEP = '[nested too deep]';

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
  /** `depth`: how many objects and arrays hold the value, the arguments themselves included. */
  const hideIn = (value: unknown, depth = 0): unknown => {
    if (depth > MAX_DEPTH) return TOO_DEEP;
    if (typeof value === 'string') return hide(value);
    if (Array.isArray(value))
      return value.map((inner) => hideIn(inner, depth + 1));
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [
          hide(key),
          hideIn(inner, depth + 1),
        ]),
      );
    }
    return value;
  };
  return { hide, hideIn };
}

/**
 * The run's checks, from what the run saw, and each question's entry, with the planted secrets
 * hidden. The requests to the fake GitHub stay out, because they hold the session's fake token.
 * So do the session's records: the grades read them, and the maintainer's sample doesn't need them.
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
      })),
      rightTool: rightFirstCall(question, run),
      correct: isCorrect(question, answer),
    };
  });
  return { checks, questions };
}
