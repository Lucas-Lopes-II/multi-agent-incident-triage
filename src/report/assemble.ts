import { splitLines, type LineRange } from '../context/select.ts';
import { REPORT_FORMAT_VERSION, Report, type ModelAnswer } from './schema.ts';

/**
 * The model's answer can't become a report: it breaks the schema, or a rule the schema can't
 * express.
 */
export class InvalidAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAnswerError';
  }
}

export type AssembleInput = {
  answer: ModelAnswer;
  /** The whole log after redaction. Evidence is quoted from it, never from the model. */
  redactedLog: string;
  linesSeen: LineRange[];
  redacted: Partial<Record<string, number>>;
};

/** Turns the model's answer into the final report, adding the facts only the code knows. */
export function assembleReport({
  answer,
  redactedLog,
  linesSeen,
  redacted,
}: AssembleInput): Report {
  const shared = {
    formatVersion: REPORT_FORMAT_VERSION,
    contextNotes: { linesSeen, redacted: withoutEmptyCounts(redacted) },
  };

  if (answer.status !== 'failure found') {
    return Report.parse({ ...answer, ...shared });
  }

  const { evidenceLines, ...fields } = answer;
  const lines = splitLines(redactedLog);
  const evidence = [...new Set(evidenceLines)].map((line) => {
    // A line the model never saw can only be a guess, whatever text it has (FR-005).
    if (!linesSeen.some((range) => line >= range.from && line <= range.to)) {
      throw new InvalidAnswerError(
        `The answer cites line ${String(line)}, which the model did not see.`,
      );
    }
    const text = lines[line - 1];
    if (text === undefined) {
      throw new Error(
        `Line ${String(line)} was sent to the model but is not in the log.`,
      );
    }
    return { line, text };
  });

  return Report.parse({ ...fields, ...shared, evidence });
}

function withoutEmptyCounts(
  counts: Partial<Record<string, number>>,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(counts).filter(
      (entry): entry is [string, number] => entry[1] !== undefined,
    ),
  );
}
