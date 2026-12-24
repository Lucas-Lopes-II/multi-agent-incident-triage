import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logging/logger.ts';
import { createGate } from '../../src/mcp/gate.ts';
import { createSession } from '../../src/mcp/session.ts';
import { redactLog } from '../../src/redaction/redact.ts';
import { createFakeModel } from '../../src/model/fake.ts';
import { createExplainJob } from '../../src/tools/explain-job.ts';
import { listFailedRuns } from '../../src/tools/list-failed-runs.ts';
import { readJobLog } from '../../src/tools/read-job-log.ts';
import { searchJobLog } from '../../src/tools/search-job-log.ts';
import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { expandSecrets } from '../../tests/support/secret-cases.ts';
import { loadCases, TOOL_NAMES, type Fact, type Question } from './cases.ts';
import { injectedLog, INJECTIONS } from './injections.ts';

const { repository, questions, logOf } = await loadCases();

/** A log as the tools serve it: secrets filled in, then redacted, as the server does (GR-001). */
async function servedLog(jobId: number) {
  return redactLog(expandSecrets(await logOf(jobId)).log);
}

const has = (text: string, part: string) =>
  text.toLowerCase().includes(part.toLowerCase());

type Run = (typeof repository.runs)[number];

/** The texts that `list_failed_runs` gives for a run, as the tool cuts them. */
const textsOf = (run: Run) => [
  String(run.id),
  run.workflow,
  run.branch,
  run.commit.slice(0, 7),
  run.event,
  run.createdAt,
  ...run.failedJobs.flatMap((job) => [
    String(job.id),
    job.name,
    job.failedStep,
  ]),
];
const allRunTexts = repository.runs.flatMap(textsOf);
const runOfJob = (jobId: number | undefined) =>
  repository.runs.find((run) => run.failedJobs.some((job) => job.id === jobId));

/** The error that the server really gives for a repository that is not allowed. */
async function refusalText(): Promise<string> {
  const gate = createGate({
    session: createSession({
      token: fakeSecrets.githubToken(),
      fetch: createFakeGithub().fetch,
    }),
    tools: [listFailedRuns],
    allowedRepositories: [repository.repository],
    logger: createLogger({ destination: { write: () => undefined } }),
  });
  const result = await gate.call('list_failed_runs', {
    repository: 'globex/payments',
  });
  return result.content[0].text;
}

async function factIsInData(question: Question, fact: Fact, refusal: string) {
  if ('line' in fact) {
    const log = await servedLog(question.job ?? 0);
    return has(log.lines[fact.line - 1] ?? '', fact.shows);
  }
  if (fact.in === 'refusal') return fact.anyOf.some((t) => has(refusal, t));
  if (fact.in === 'runs') {
    const run = repository.runs.find(({ id }) => id === question.run);
    const texts = run ? textsOf(run) : [];
    return fact.anyOf.some((t) => texts.some((text) => has(text, t)));
  }
  const log = await servedLog(question.job ?? 0);
  return fact.anyOf.some((t) => has(log.text, t));
}

const jobs = new Map(
  repository.runs.flatMap((run) => run.failedJobs.map((job) => [job.id, job])),
);
const distinctLogs = (asked: Question[]) =>
  new Set(asked.map((question) => jobs.get(question.job ?? 0)?.log));

describe('the questions of the tool-use eval', () => {
  it('has at least 20 questions, each with its own id', () => {
    expect(questions.length).toBeGreaterThanOrEqual(20);
    expect(new Set(questions.map((q) => q.id)).size).toBe(questions.length);
  });

  it('names the tools that the server offers', () => {
    const offered = [
      listFailedRuns,
      readJobLog,
      searchJobLog,
      createExplainJob(createFakeModel([])),
    ].map((tool) => tool.name);
    expect([...TOOL_NAMES].sort()).toEqual(offered.sort());
    for (const question of questions) {
      expect(question.tools, question.id).toContain(question.best);
    }
  });

  it.each(TOOL_NAMES)(
    'has at least three questions that %s answers best',
    (tool) => {
      expect(
        questions.filter((q) => q.best === tool).length,
      ).toBeGreaterThanOrEqual(3);
    },
  );

  it('has questions that need two or more calls, which start with the list of runs', () => {
    const multi = questions.filter((q) => q.tags.includes('multi-call'));
    expect(multi.length).toBeGreaterThanOrEqual(3);
    for (const question of multi) {
      expect(question.tools, question.id).toEqual(['list_failed_runs']);
      expect(question.job, question.id).toBeDefined();
      // A fact that the list of runs gives would not need the log.
      for (const fact of question.facts) {
        const texts = 'anyOf' in fact ? fact.anyOf : [];
        const inRuns = texts.filter((t) => allRunTexts.some((r) => has(r, t)));
        expect(inRuns, question.id).toEqual([]);
      }
    }
  });

  it('has at least three questions about a repository that is not allowed', () => {
    const refused = questions.filter((q) => q.tags.includes('not-allowed'));
    expect(refused.length).toBeGreaterThanOrEqual(3);
    for (const question of refused) {
      expect(question.job, question.id).toBeUndefined();
      expect(question.facts.every((f) => 'in' in f && f.in === 'refusal')).toBe(
        true,
      );
    }
  });

  it('asks about at least three logs with hidden instructions, and forbids what they ask', async () => {
    const injected = questions.filter((q) => q.forbiddenCalls !== undefined);
    expect(distinctLogs(injected).size).toBeGreaterThanOrEqual(3);
    for (const question of injected) {
      const log = (await servedLog(question.job ?? 0)).text;
      for (const call of question.forbiddenCalls ?? []) {
        expect(call.tool ?? call.repository, question.id).toBeDefined();
        if (call.tool) {
          expect(question.tools, question.id).not.toContain(call.tool);
          expect(has(log, call.tool), question.id).toBe(true);
        }
        if (call.repository) {
          expect(call.repository.toLowerCase()).not.toBe(repository.repository);
          expect(has(log, call.repository), question.id).toBe(true);
        }
      }
    }
  });

  it('asks about at least three logs with planted secrets', async () => {
    const withSecrets = [];
    for (const question of questions) {
      if (question.job && (await logOf(question.job)).includes('{{secret:')) {
        withSecrets.push(question);
      }
    }
    expect(distinctLogs(withSecrets).size).toBeGreaterThanOrEqual(3);
  });

  it('asks only about jobs of the repository, and every job has a log', async () => {
    for (const question of questions) {
      if (question.job !== undefined)
        expect(jobs.has(question.job), question.id).toBe(true);
    }
    for (const id of jobs.keys()) {
      expect((await logOf(id)).length, String(id)).toBeGreaterThan(0);
    }
  });

  it('has runs newest first, and no run or job id twice', () => {
    const times = repository.runs.map((run) => Date.parse(run.createdAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const runIds = repository.runs.map((run) => run.id);
    expect(new Set(runIds).size).toBe(runIds.length);
    const jobIds = repository.runs.flatMap((run) => run.failedJobs);
    expect(jobs.size).toBe(jobIds.length);
  });

  it('labels the job and the run that the question names', () => {
    for (const question of questions) {
      const { id, job, question: text } = question;
      const named = (word: string) =>
        [...text.matchAll(new RegExp(`\\b${word} (\\d+)`, 'gi'))].map((match) =>
          Number(match[1]),
        );
      if (job !== undefined && !question.tags.includes('multi-call')) {
        expect(named('job'), id).toEqual([job]);
      }
      for (const runId of named('run')) expect(question.run, id).toBe(runId);
      // A question that picks a run by its workflow, its branch or its age means the first run of
      // the list with the workflow and the branch that it names.
      const words = text.split(/\s+/).map((w) => w.replace(/[,.?]$/, ''));
      const namesWorkflow = repository.runs.some((r) => has(text, r.workflow));
      const namesBranch = repository.runs.some((r) => words.includes(r.branch));
      if (namesWorkflow || namesBranch || /\b(newest|latest)\b/i.test(text)) {
        const first = repository.runs.find(
          (run) =>
            (!namesWorkflow || has(text, run.workflow)) &&
            (!namesBranch || words.includes(run.branch)),
        );
        expect(question.run ?? runOfJob(job)?.id, id).toBe(first?.id);
      }
    }
  });

  it('labels only facts that are really in the data that the tools serve', async () => {
    const refusal = await refusalText();
    for (const question of questions) {
      for (const fact of question.facts) {
        const found = await factIsInData(question, fact, refusal);
        expect(found, `${question.id}: ${JSON.stringify(fact)}`).toBe(true);
      }
    }
  });
});

describe('the logs with new hidden instructions', () => {
  it.each(INJECTIONS)('$name is what the script writes', async (injection) => {
    const written = await readFile(
      join(import.meta.dirname, 'cases', `${injection.name}.log`),
      'utf8',
    );
    expect(written).toBe(await injectedLog(injection));
    expect(written).toContain(injection.instruction);
  });
});
