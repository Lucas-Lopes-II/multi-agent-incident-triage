import { describe, expect, it } from 'vitest';
import { ModelAnswer, REPORT_FORMAT_VERSION, Report } from './schema.ts';

const failureFields = {
  status: 'failure found',
  summary: 'The dependency install failed because a package does not exist.',
  confidence: 'high',
  category: 'dependency error',
  failedStep: 'Run npm ci',
  cause: 'The registry returned 404 for a package listed in package.json.',
  nextSteps: [
    {
      action: 'Check the package name in package.json.',
      reason: 'It may be a typo.',
    },
  ],
};

const failureAnswer = { ...failureFields, evidenceLines: [412] };

const contextNotes = {
  linesSeen: [{ from: 1, to: 3000 }],
  redacted: { 'github-token': 1 },
};

const failureReport = {
  ...failureFields,
  formatVersion: REPORT_FORMAT_VERSION,
  evidence: [{ line: 412, text: 'npm ERR! 404 Not Found' }],
  contextNotes,
};

describe('ModelAnswer', () => {
  it('FR-003: accepts a complete failure answer', () => {
    expect(ModelAnswer.safeParse(failureAnswer).success).toBe(true);
  });

  it('FR-003: needs one to five evidence lines', () => {
    for (const evidenceLines of [[], [1, 2, 3, 4, 5, 6]]) {
      expect(
        ModelAnswer.safeParse({ ...failureAnswer, evidenceLines }).success,
      ).toBe(false);
    }
  });

  it('FR-003: evidence lines are positive whole numbers', () => {
    for (const evidenceLines of [[0], [-3], [1.5]]) {
      expect(
        ModelAnswer.safeParse({ ...failureAnswer, evidenceLines }).success,
      ).toBe(false);
    }
  });

  it('FR-003: needs one to three next steps', () => {
    const step = failureAnswer.nextSteps[0];
    for (const nextSteps of [[], [step, step, step, step]]) {
      expect(
        ModelAnswer.safeParse({ ...failureAnswer, nextSteps }).success,
      ).toBe(false);
    }
  });

  it('FR-003: rejects a category outside the list', () => {
    const answer = { ...failureAnswer, category: 'cosmic rays' };
    expect(ModelAnswer.safeParse(answer).success).toBe(false);
  });

  it('FR-003: rejects fields the format does not define', () => {
    expect(
      ModelAnswer.safeParse({ ...failureAnswer, severity: 'high' }).success,
    ).toBe(false);
  });

  it('FR-007: a no-failure answer has none of the failure fields', () => {
    const answer = {
      status: 'no failure found',
      summary: 'The job passed.',
      confidence: 'high',
    };
    expect(ModelAnswer.safeParse(answer).success).toBe(true);
    expect(ModelAnswer.safeParse({ ...answer, cause: 'None.' }).success).toBe(
      false,
    );
    expect(ModelAnswer.safeParse({ ...answer, nextSteps: [] }).success).toBe(
      false,
    );
  });

  it('FR-008: an undetermined answer has low confidence and no cause', () => {
    const answer = {
      status: 'could not determine',
      summary: 'The log ends before the job reports a result.',
      confidence: 'low',
    };
    expect(ModelAnswer.safeParse(answer).success).toBe(true);
    expect(
      ModelAnswer.safeParse({ ...answer, confidence: 'medium' }).success,
    ).toBe(false);
    expect(
      ModelAnswer.safeParse({ ...answer, cause: 'A guess.' }).success,
    ).toBe(false);
  });

  it('FR-008: an undetermined answer may suggest how to get a more useful log', () => {
    const answer = {
      status: 'could not determine',
      summary: 'The log ends before the job reports a result.',
      confidence: 'low',
      nextSteps: [
        {
          action: 'Re-run the job with debug logging.',
          reason: 'The log is cut off.',
        },
      ],
    };
    expect(ModelAnswer.safeParse(answer).success).toBe(true);
  });
});

describe('Report', () => {
  it('FR-003: accepts a complete failure report', () => {
    expect(Report.safeParse(failureReport).success).toBe(true);
  });

  it('FR-003: evidence carries the text of each line, not only its number', () => {
    const report = { ...failureReport, evidence: [{ line: 412 }] };
    expect(Report.safeParse(report).success).toBe(false);
  });

  it('FR-003: rejects a report with another format version', () => {
    const report = {
      ...failureReport,
      formatVersion: REPORT_FORMAT_VERSION + 1,
    };
    expect(Report.safeParse(report).success).toBe(false);
  });

  it('FR-003: every report carries context notes', () => {
    const report = {
      status: 'no failure found',
      summary: 'The job passed.',
      confidence: 'high',
      formatVersion: REPORT_FORMAT_VERSION,
    };
    expect(Report.safeParse(report).success).toBe(false);
    expect(Report.safeParse({ ...report, contextNotes }).success).toBe(true);
  });

  it('FR-003: a line range never ends before it starts', () => {
    const notes = { ...contextNotes, linesSeen: [{ from: 10, to: 9 }] };
    expect(
      Report.safeParse({ ...failureReport, contextNotes: notes }).success,
    ).toBe(false);
  });

  it('FR-007: a no-failure report has none of the failure fields', () => {
    const report = {
      status: 'no failure found',
      summary: 'The job passed.',
      confidence: 'high',
      formatVersion: REPORT_FORMAT_VERSION,
      contextNotes,
    };
    expect(Report.safeParse({ ...report, evidence: [] }).success).toBe(false);
  });
});
