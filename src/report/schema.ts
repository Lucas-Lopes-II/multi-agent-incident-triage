import { z } from 'zod';

// Bump this when the report changes shape: other programs (the pull request comment, the
// agents of later milestones) parse the report, so a change must be visible to them.
export const REPORT_FORMAT_VERSION = 1;

export const Category = z.enum([
  'test failure',
  'build error',
  'dependency error',
  'static check',
  'configuration error',
  'infrastructure',
  'other',
]);

export const Confidence = z.enum(['high', 'medium', 'low']);

const lineNumber = z.number().int().positive();

const NextStep = z.strictObject({
  action: z.string().min(1),
  reason: z.string().min(1),
});

const FailureAnswer = z.strictObject({
  status: z.literal('failure found'),
  summary: z.string().min(1),
  confidence: Confidence,
  category: Category,
  failedStep: z.string().min(1),
  cause: z.string().min(1),
  // Line numbers only: the code copies the text from the log, so a quote can't be wrong (FR-005).
  evidenceLines: z.array(lineNumber).min(1).max(5),
  nextSteps: z.array(NextStep).min(1).max(3),
});

const NoFailureAnswer = z.strictObject({
  status: z.literal('no failure found'),
  summary: z.string().min(1),
  confidence: Confidence,
});

const UndeterminedAnswer = z.strictObject({
  status: z.literal('could not determine'),
  summary: z.string().min(1),
  confidence: z.literal('low'),
  nextSteps: z.array(NextStep).max(3).optional(),
});

// A plain union, not a discriminated one: it becomes `anyOf` in JSON Schema, which the
// structured-outputs API accepts.
export const ModelAnswer = z.union([
  FailureAnswer,
  NoFailureAnswer,
  UndeterminedAnswer,
]);
export type ModelAnswer = z.infer<typeof ModelAnswer>;

const LineRange = z
  .strictObject({ from: lineNumber, to: lineNumber })
  .refine((range) => range.from <= range.to, {
    error: 'A line range must not end before it starts.',
  });

// Facts the code computes itself, never the model.
export const ContextNotes = z.strictObject({
  linesSeen: z.array(LineRange),
  redacted: z.record(z.string(), z.number().int().nonnegative()),
});

const reportFields = {
  formatVersion: z.literal(REPORT_FORMAT_VERSION),
  contextNotes: ContextNotes,
};

const Evidence = z.strictObject({ line: lineNumber, text: z.string() });

const FailureFindings = FailureAnswer.omit({ evidenceLines: true }).extend({
  evidence: z.array(Evidence).min(1).max(5),
});

/** The report without the fields that the code writes: what the model chose, and the evidence. */
export const Findings = z.discriminatedUnion('status', [
  FailureFindings,
  NoFailureAnswer,
  UndeterminedAnswer,
]);

export const Report = z.discriminatedUnion('status', [
  FailureFindings.extend(reportFields),
  NoFailureAnswer.extend(reportFields),
  UndeterminedAnswer.extend(reportFields),
]);
export type Report = z.infer<typeof Report>;
