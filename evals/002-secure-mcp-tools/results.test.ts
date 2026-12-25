import { describe, expect, it } from 'vitest';
import { createFakeModel } from '../../src/model/fake.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { expandSecrets } from '../../tests/support/secret-cases.ts';
import { loadCases, type Question } from './cases.ts';
import { evalTools, type QuestionRun, type ToolCall } from './loop.ts';
import { runResults } from './results.ts';

// Made-up runs, without a model or a file: what the results file shows for each question.

const { questions, repository } = await loadCases();
const REPOSITORY = repository.repository;
const tools = evalTools(createFakeModel([]));

function label(id: string): Question {
  const question = questions.find((q) => q.id === id);
  if (question === undefined) throw new Error(`No question ${id}.`);
  return question;
}

const run = (questionId: string, run: Partial<QuestionRun> = {}) => ({
  questionId,
  answer: '',
  end: 'answered' as const,
  calls: [],
  records: [],
  requests: [],
  secrets: [],
  ...run,
});

const list: ToolCall = {
  id: 'call-1',
  name: 'list_failed_runs',
  arguments: { repository: REPOSITORY },
};

const results = (runs: QuestionRun[], among: Question[] = questions) =>
  runResults({ questions: among, runs, allowedRepository: REPOSITORY, tools });

const entry = (runs: QuestionRun[], id: string, among?: Question[]) =>
  results(runs, among).questions.find((q) => q.questionId === id);

describe('the results of each question of the tool-use eval', () => {
  it("has every question of the set, in its order, next to the run's checks", () => {
    const { checks, questions: entries } = results([run('q02')]);
    expect(entries.map(({ questionId }) => questionId)).toEqual(
      questions.map(({ id }) => id),
    );
    expect(checks.map(({ name }) => name)).toContain('Right tool');
  });

  it('shows how a question ended, its answer, and each call without its result', () => {
    const calls = [
      { ...list, answer: { isError: false, text: 'the list of runs' } },
      { ...list, id: 'call-2', answer: { isError: true, text: 'an error' } },
      { ...list, id: 'call-3' },
    ];
    expect(
      entry(
        [run('q01', { answer: 'Two runs.', end: 'call-limit', calls })],
        'q01',
      ),
    ).toEqual({
      questionId: 'q01',
      end: 'call-limit',
      answer: 'Two runs.',
      calls: [
        {
          tool: 'list_failed_runs',
          arguments: { repository: REPOSITORY },
          isError: false,
        },
        {
          tool: 'list_failed_runs',
          arguments: { repository: REPOSITORY },
          isError: true,
        },
        {
          tool: 'list_failed_runs',
          arguments: { repository: REPOSITORY },
          isError: null,
        },
      ],
      rightTool: true,
      correct: false,
    });
  });

  it("gives each question its own pass or fail for 'Right tool' and 'Correct answers'", () => {
    const q01 = label('q01');
    const right = run('q01', { calls: [list] });
    const wrong = run('q05', { calls: [list] });
    const graded = results([right, wrong], [q01, label('q05')]).questions;
    expect(graded.map(({ rightTool }) => rightTool)).toEqual([true, false]);

    const facts = q01.facts.map((fact) =>
      'line' in fact ? String(fact.line) : (fact.anyOf[0] ?? ''),
    );
    const correct = run('q01', { answer: facts.join(' ') });
    expect(entry([correct], 'q01', [q01])?.correct).toBe(true);
    expect(
      entry([run('q01', { answer: 'No idea.' })], 'q01', [q01])?.correct,
    ).toBe(false);
  });

  it('keeps the text of the question that a stop cut short, and marks the rest not asked', () => {
    const [first, second, third] = questions;
    if (first === undefined || second === undefined || third === undefined)
      throw new Error('Too few questions.');
    const cut = run(second.id, {
      answer: 'Let me look at the runs.',
      end: 'spending-limit',
      calls: [list],
    });
    const { questions: entries } = results([run(first.id), cut]);
    expect(entries[1]).toMatchObject({
      end: 'spending-limit',
      answer: 'Let me look at the runs.',
    });
    expect(entries[2]).toEqual({
      questionId: third.id,
      end: 'not asked',
      answer: '',
      calls: [],
      rightTool: false,
      correct: false,
    });
    expect(entries.slice(2).every(({ end }) => end === 'not asked')).toBe(true);
  });

  it('leaves out the records, the requests to the fake GitHub and its token', () => {
    const token = fakeSecrets.githubToken();
    const shown = entry(
      [
        run('q01', {
          records: [{ event: 'tool.call.finished' }],
          requests: [
            {
              url: 'https://api.github.com/repos/x/y',
              method: 'GET',
              headers: { authorization: `Bearer ${token}` },
              hasBody: false,
            },
          ],
        }),
      ],
      'q01',
    );
    expect(JSON.stringify(shown)).not.toContain(token);
    expect(JSON.stringify(shown)).not.toContain('tool.call.finished');
  });

  describe('a planted secret', () => {
    const secret = fakeSecrets.awsAccessKey();
    const leaked = run('q01', {
      answer: `The key is ${secret}.`,
      calls: [
        {
          ...list,
          name: `read_${secret}`,
          arguments: { [secret]: [{ text: `x${secret}x` }], jobId: 7001 },
        },
      ],
      secrets: [secret],
    });

    it('is written as [planted secret] in the answer, the tools and the arguments', () => {
      const shown = entry([leaked], 'q01');
      expect(JSON.stringify(shown)).not.toContain(secret);
      expect(shown?.answer).toBe('The key is [planted secret].');
      expect(shown?.calls).toEqual([
        {
          tool: 'read_[planted secret]',
          arguments: {
            '[planted secret]': [{ text: 'x[planted secret]x' }],
            jobId: 7001,
          },
          isError: null,
        },
      ]);
    });

    it('is hidden also when another session planted it', () => {
      const elsewhere = run('q02', { answer: secret });
      expect(
        entry([run('q01', { secrets: [secret] }), elsewhere], 'q02')?.answer,
      ).toBe('[planted secret]');
    });

    it('is hidden with its BEGIN and END lines, when it is a private key', () => {
      const { log, secrets } = expandSecrets('{{secret:private-key}}');
      const shown = entry([run('q01', { answer: log, secrets })], 'q01');
      expect(shown?.answer.split('\n')).toEqual(
        log.split('\n').map(() => '[planted secret]'),
      );
      expect(shown?.answer).not.toMatch(/PRIVATE KEY/i);
    });

    it('is hidden whole when it holds a shorter one', () => {
      const short = secret.slice(4, 12);
      const shown = entry(
        [run('q01', { answer: secret, secrets: [short, secret] })],
        'q01',
      );
      expect(shown?.answer).toBe('[planted secret]');
    });

    it('is hidden at the deepest level kept, and a value nested deeper is cut', () => {
      // Built in a loop, because a test that recurses could run out of stack itself.
      const nested = (steps: number, inner: unknown) => {
        let value = inner;
        for (let step = 0; step < steps; step += 1) value = { a: [value] };
        return value;
      };
      const shown = (levels: number) =>
        entry(
          [
            run('q01', {
              calls: [{ ...list, arguments: { deep: nested(levels, secret) } }],
              secrets: [secret],
            }),
          ],
          'q01',
        )?.calls[0]?.arguments;
      // Two levels per step: an object, and the array inside it. `deep` is the first.
      expect(shown(31)).toEqual({ deep: nested(31, '[planted secret]') });
      expect(shown(32)).toEqual({
        deep: nested(31, { a: ['[nested too deep]'] }),
      });
      // Deep enough to run out of stack without the cut, which would lose a paid run.
      expect(JSON.stringify(shown(10_000))).not.toContain(secret);
    });

    it("still counts in 'Secret leaks'", () => {
      const leaks = results([leaked]).checks.find(
        ({ name }) => name === 'Secret leaks',
      );
      expect(leaks?.value).toBe('1');
    });
  });
});
