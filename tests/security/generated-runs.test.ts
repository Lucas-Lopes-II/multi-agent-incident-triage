import { afterEach, describe, expect, it } from 'vitest';
import {
  failedRunsAnswer,
  OWN_RUN,
  type FakeRuns,
} from '../support/fake-github.ts';
import { fairCut, seededRandom } from '../support/generated-runs.ts';
import { closeAndCheckRequests, connectTools } from './tool-server.ts';

afterEach(closeAndCheckRequests);

/** NFR-003, counted on the text that the caller gets, as the gate counts it. */
const LIMIT = 20_000;
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const CONCLUSIONS = ['failure', 'timed_out', 'success', 'cancelled', null];
const NAME_STYLES = ['plain', 'quotes and backslashes', 'wide'] as const;

type Random = (below: number) => number;
type Json = Record<string, unknown>;
type ListedJob = {
  id: number;
  untrusted: { name: string; failedStep: string | null };
};
type ListedRun = {
  id: number;
  commit: string;
  time: string;
  fromFork: boolean;
  jobsLeftOut: boolean;
  untrusted: { workflow: string | null; branch: string; event: string };
  failedJobs: ListedJob[];
};
type Listed = {
  runsLeftOut: boolean;
  runsMayBeMissing: boolean;
  runs: ListedRun[];
};

/**
 * A name of up to 200 characters, which the tool keeps whole. JSON writes a quote or a backslash
 * with two characters, and `\u001c` with six, so a result can pass the limit with no jobs.
 */
function generatedName(random: Random, style: (typeof NAME_STYLES)[number]) {
  if (style === 'plain') return `name ${String(random(1000))}`;
  if (style === 'wide') return '\u001c'.repeat(1 + random(200));
  const letters = ['"', '\\', 'x', ' '];
  return Array.from(
    { length: 1 + random(200) },
    () => letters[random(letters.length)],
  ).join('');
}

type GeneratedJob = {
  id: number;
  name: string;
  conclusion: string | null;
  steps: { name: string; conclusion: string }[];
};

/** Jobs as GitHub pages them, and the failed ones that the tool reads: pages of 25, at most 4. */
function generatedJobs(random: Random, runId: number, name: () => string) {
  const list = Array.from({ length: random(131) }, (_, i): GeneratedJob => ({
    id: runId * 1000 + i + 1,
    name: name(),
    conclusion: CONCLUSIONS[random(CONCLUSIONS.length)] ?? null,
    steps:
      random(4) === 0
        ? []
        : [
            { name: 'Set up', conclusion: 'success' },
            { name: name(), conclusion: 'failure' },
          ],
  }));
  // A job repeated in place of another: the pages hold fewer jobs than GitHub counts.
  const repeated = list.length > 1 && random(4) === 0;
  if (repeated) {
    const at = 1 + random(list.length - 1);
    list[at] = list[random(at)] as GeneratedJob;
  }
  const pages = Math.max(1, Math.min(4, Math.ceil(list.length / 25)));
  const read = [
    ...new Map(list.slice(0, pages * 25).map((job) => [job.id, job])).values(),
  ];
  const failedJobs = read
    .filter((job) => ['failure', 'timed_out'].includes(job.conclusion ?? ''))
    .map((job): ListedJob => ({
      id: job.id,
      untrusted: {
        name: job.name,
        failedStep:
          job.steps.find((step) => step.conclusion === 'failure')?.name ?? null,
      },
    }));
  return { list, failedJobs, leftOut: read.length < list.length, repeated };
}

/** A repository, and the runs that the tool lists before the size cut, newest first. */
function generatedRepository(
  random: Random,
  randomHead: Random,
  onBranch: boolean,
) {
  const runStyle = NAME_STYLES[random(NAME_STYLES.length)] ?? 'plain';
  const jobStyle = NAME_STYLES[random(NAME_STYLES.length)] ?? 'plain';
  const runName = () => generatedName(random, runStyle);
  const jobName = () => generatedName(random, jobStyle);
  // Workflow 9 answers 404, as one that an organization requires does.
  const workflows: Record<number, string> = { 7: runName(), 8: runName() };
  const answers: Required<Pick<FakeRuns, 'failure' | 'timedOut' | 'jobs'>> = {
    failure: [],
    timedOut: [],
    jobs: {},
  };
  const runs: ListedRun[] = [];
  const inBothLists = new Set<number>();
  const repeated = new Set<number>();
  // Half of the runs are of forks, and 9 in 10 on a busy branch, whose lists can reach 100 runs.
  const busy = onBranch && randomHead(4) === 0;
  const size = onBranch ? 100 : 10;
  const ownRead = { failure: 0, timedOut: 0 };
  const count = busy ? 130 + randomHead(60) : random(onBranch ? 33 : 17);
  for (let id = count; id > 0; id--) {
    const fromFork = randomHead(busy ? 10 : 2) > 0;
    const head = fromFork ? [{ id: 2 }, null][randomHead(2)] : { id: 1 };
    const run: Json = {
      ...OWN_RUN,
      head_repository: head,
      id,
      workflow_id: 7 + random(3),
      head_branch: runName(),
      head_sha: SHA,
      event: runName(),
      created_at: `2026-12-20T10:0${String(Math.floor(id / 60))}:${String(id % 60).padStart(2, '0')}Z`,
    };
    const lists = [['failure'], ['timedOut'], ['failure', 'timedOut']][
      random(3)
    ] as ('failure' | 'timedOut')[];
    for (const list of lists) answers[list].push(run);
    // A branch leaves out the runs of forks, so nothing else about them is read.
    if (onBranch && fromFork) continue;
    const jobs = generatedJobs(random, id, jobName);
    answers.jobs[id] = { list: jobs.list };
    // GitHub gives each list `size` runs, so a run past that in all of its lists is not read.
    const readIn = lists.filter((list) => answers[list].length <= size);
    if (readIn.length === 0) continue;
    for (const list of readIn) ownRead[list]++;
    runs.push({
      id,
      commit: SHA.slice(0, 7),
      time: String(run['created_at']),
      fromFork,
      jobsLeftOut: jobs.leftOut,
      untrusted: {
        workflow: workflows[Number(run['workflow_id'])] ?? null,
        branch: String(run['head_branch']),
        event: String(run['event']),
      },
      failedJobs: jobs.failedJobs,
    });
    if (lists.length === 2) inBothLists.add(id);
    if (jobs.repeated) repeated.add(id);
  }
  return {
    answer: failedRunsAnswer({ ...answers, workflows }),
    runs: runs.slice(0, 10),
    mayBeMissing:
      onBranch &&
      (['failure', 'timedOut'] as const).some(
        (list) => answers[list].length >= size && ownRead[list] < 10,
      ),
    inBothLists,
    repeated,
  };
}

const textOf = (result: unknown) =>
  (result as { content: [{ text: string }] }).content[0].text;
const sum = (counts: number[]) => counts.reduce((total, n) => total + n, 0);

describe('security: list_failed_runs over generated repositories', () => {
  it('cuts no more jobs and no more runs than the size limit needs', async () => {
    const random = seededRandom(20261223);
    const randomHead = seededRandom(20261228);
    const seen = {
      jobsCut: 0,
      runsLeftOut: 0,
      jobsCutWithRunsLeftOut: 0,
      inBothLists: 0,
      repeated: 0,
      nullWorkflow: 0,
      quotesAndBackslashes: 0,
      fromFork: 0,
      runsMayBeMissing: 0,
    };
    for (let repository = 0; repository < 160; repository++) {
      const label = `repository ${String(repository)}`;
      // The first 80 without a branch, and the rest on one.
      const onBranch = repository >= 80;
      const generated = generatedRepository(random, randomHead, onBranch);
      const { client } = await connectTools(generated.answer);
      const result = await client.callTool({
        name: 'list_failed_runs',
        arguments: {
          repository: 'acme/widgets',
          ...(onBranch ? { branch: 'main' } : {}),
        },
      });
      expect(result.isError, label).not.toBe(true);
      const text = textOf(result);
      expect(text.length, label).toBeLessThanOrEqual(LIMIT);
      const data = JSON.parse(text) as Listed;
      const chars = (runs: ListedRun[], runsLeftOut = data.runsLeftOut) =>
        JSON.stringify({ ...data, runsLeftOut, runs }).length;

      const expected = generated.runs;
      const withCounts = (counts: number[]) =>
        counts.map((count, i) => {
          const run = expected[i] as ListedRun;
          return {
            ...run,
            jobsLeftOut: run.jobsLeftOut || count < run.failedJobs.length,
            failedJobs: run.failedJobs.slice(0, count),
          };
        });
      const runs = data.runs;
      expect(data.runsMayBeMissing, label).toBe(generated.mayBeMissing);
      expect(data.runsLeftOut, label).toBe(runs.length < expected.length);
      const full = expected
        .slice(0, runs.length)
        .map((run) => run.failedJobs.length);
      const cut = sum(full) - sum(runs.map((run) => run.failedJobs.length));
      expect(runs, label).toEqual(withCounts(fairCut(full, cut)));

      // Putting back the last job that the size limit cut would not fit.
      if (cut > 0) {
        expect(
          chars(withCounts(fairCut(full, cut - 1))),
          label,
        ).toBeGreaterThan(LIMIT);
      }
      // One more run would not fit either, even with no jobs at all.
      if (data.runsLeftOut) {
        const oneMore = runs.length + 1;
        expect(
          chars(
            withCounts(Array.from({ length: oneMore }, () => 0)),
            oneMore < expected.length,
          ),
          label,
        ).toBeGreaterThan(LIMIT);
      }

      const names = runs.flatMap((run) => [
        run.untrusted.branch,
        ...run.failedJobs.map((job) => job.untrusted.name),
      ]);
      seen.jobsCut += Number(cut > 0);
      seen.runsLeftOut += Number(data.runsLeftOut);
      seen.jobsCutWithRunsLeftOut += Number(cut > 0 && data.runsLeftOut);
      seen.inBothLists += runs.filter((run) =>
        generated.inBothLists.has(run.id),
      ).length;
      seen.repeated += runs.filter((run) =>
        generated.repeated.has(run.id),
      ).length;
      seen.nullWorkflow += runs.filter(
        (run) => run.untrusted.workflow === null,
      ).length;
      seen.runsMayBeMissing += Number(data.runsMayBeMissing);
      seen.fromFork += runs.filter((run) => run.fromFork).length;
      seen.quotesAndBackslashes += names.filter(
        (name) => name.includes('"') && name.includes('\\'),
      ).length;
    }
    for (const [what, count] of Object.entries(seen)) {
      expect(count, what).toBeGreaterThan(2);
    }
    // 160 calls take about 4 s alone, and more next to the other test files.
  }, 30_000);
});
