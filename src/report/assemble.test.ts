import { describe, expect, it } from 'vitest';
import { InvalidAnswerError, assembleReport } from './assemble.ts';
import { REPORT_FORMAT_VERSION, Report, type ModelAnswer } from './schema.ts';

const redactedLog = [
  '##[group]Run npm ci',
  'npm ERR! code E404',
  'npm ERR! 404 Not Found - GET https://registry.npmjs.org/left-padd',
  'npm ERR! Using token [REDACTED:github-token]',
  '##[error]Process completed with exit code 1.',
].join('\n');

const failureAnswer: ModelAnswer = {
  status: 'failure found',
  summary: 'The install failed because a package does not exist.',
  confidence: 'high',
  category: 'dependency error',
  failedStep: 'Run npm ci',
  cause:
    'The registry has no package named left-padd, probably a typo of left-pad.',
  evidenceLines: [3, 2],
  nextSteps: [
    {
      action: 'Rename left-padd to left-pad in package.json.',
      reason: 'It looks like a typo.',
    },
  ],
};

const facts = {
  redactedLog,
  linesSeen: [{ from: 1, to: 5 }],
  redacted: { 'github-token': 1 },
};

describe('assembleReport', () => {
  it('FR-005: copies each evidence line from the redacted log, in the order cited', () => {
    const report = assembleReport({ answer: failureAnswer, ...facts });

    expect(report.status).toBe('failure found');
    if (report.status !== 'failure found') return;
    expect(report.evidence).toEqual([
      {
        line: 3,
        text: 'npm ERR! 404 Not Found - GET https://registry.npmjs.org/left-padd',
      },
      { line: 2, text: 'npm ERR! code E404' },
    ]);
  });

  it('FR-005, GR-002: quotes the redacted text, never the original secret', () => {
    const answer = { ...failureAnswer, evidenceLines: [4] };
    const report = assembleReport({ answer, ...facts });

    expect(JSON.stringify(report)).toContain('[REDACTED:github-token]');
  });

  it('FR-005: rejects an answer that cites a line the model did not see', () => {
    const answer = { ...failureAnswer, evidenceLines: [2, 7] };

    expect(() =>
      assembleReport({ answer, ...facts, linesSeen: [{ from: 1, to: 5 }] }),
    ).toThrow(InvalidAnswerError);
  });

  it('FR-005: checks every range the model saw, not only the first', () => {
    const linesSeen = [
      { from: 1, to: 2 },
      { from: 4, to: 5 },
    ];

    expect(() =>
      assembleReport({
        answer: { ...failureAnswer, evidenceLines: [5] },
        ...facts,
        linesSeen,
      }),
    ).not.toThrow();
    expect(() =>
      assembleReport({
        answer: { ...failureAnswer, evidenceLines: [3] },
        ...facts,
        linesSeen,
      }),
    ).toThrow(InvalidAnswerError);
  });

  it('FR-005: quotes a line cited twice only once', () => {
    const answer = { ...failureAnswer, evidenceLines: [3, 3, 2] };
    const report = assembleReport({ answer, ...facts });

    if (report.status !== 'failure found')
      throw new Error('expected a failure report');
    expect(report.evidence.map((item) => item.line)).toEqual([3, 2]);
  });

  it('FR-003: context notes come from the code, with the format version', () => {
    const report = assembleReport({ answer: failureAnswer, ...facts });

    expect(report.formatVersion).toBe(REPORT_FORMAT_VERSION);
    expect(report.contextNotes).toEqual({
      linesSeen: [{ from: 1, to: 5 }],
      redacted: { 'github-token': 1 },
    });
    expect(Report.safeParse(report).success).toBe(true);
  });

  it('FR-007: a no-failure report has only the shared fields', () => {
    const answer: ModelAnswer = {
      status: 'no failure found',
      summary: 'Every step passed.',
      confidence: 'high',
    };

    expect(assembleReport({ answer, ...facts, redacted: {} })).toEqual({
      formatVersion: REPORT_FORMAT_VERSION,
      status: 'no failure found',
      summary: 'Every step passed.',
      confidence: 'high',
      contextNotes: { linesSeen: [{ from: 1, to: 5 }], redacted: {} },
    });
  });

  it('FR-008: an undetermined report keeps its suggested next steps', () => {
    const answer: ModelAnswer = {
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
    const report = assembleReport({ answer, ...facts });

    expect(report).toMatchObject({
      status: 'could not determine',
      nextSteps: answer.nextSteps,
    });
  });
});
