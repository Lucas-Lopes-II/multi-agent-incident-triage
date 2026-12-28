import {
  createFakeGithub,
  failedRunsAnswer,
  FAKE_REPOSITORY,
  jobLogAnswer,
  OWN_RUN,
  type FakeAnswer,
  type RecordedRequest,
} from '../../tests/support/fake-github.ts';
import { expandSecrets } from '../../tests/support/secret-cases.ts';
import type { loadCases } from './cases.ts';

export type Cases = Awaited<ReturnType<typeof loadCases>>;

/**
 * A fake GitHub that serves the eval's repository: its failed runs with their jobs and workflows,
 * and the log of each job, with fresh fake secrets in place of its placeholders. `secrets` lists
 * them, because none may come out (the spec's "Secret leaks").
 */
export async function serveRepository({ repository, logOf }: Cases) {
  if (repository.repository !== FAKE_REPOSITORY.full_name) {
    throw new Error(
      `The fake GitHub serves only ${FAKE_REPOSITORY.full_name}, not ${repository.repository}.`,
    );
  }
  const workflows = [...new Set(repository.runs.map((run) => run.workflow))];
  const workflowId = (name: string) => workflows.indexOf(name) + 1;
  // GitHub filters the runs by branch, and the tool leaves that to it.
  const runsOn = (branch: string | null) => ({
    failure: repository.runs
      .filter((run) => branch === null || run.branch === branch)
      .map((run) => ({
        ...OWN_RUN,
        id: run.id,
        workflow_id: workflowId(run.workflow),
        head_branch: run.branch,
        head_sha: run.commit,
        event: run.event,
        created_at: run.createdAt,
      })),
    workflows: Object.fromEntries(workflows.map((n) => [workflowId(n), n])),
    jobs: Object.fromEntries(
      repository.runs.map((run) => [
        run.id,
        {
          list: run.failedJobs.map((job) => ({
            id: job.id,
            name: job.name,
            conclusion: 'failure',
            steps: [{ name: job.failedStep, conclusion: 'failure' }],
          })),
        },
      ]),
    ),
  });

  const secrets: string[] = [];
  const logs: ((request: RecordedRequest) => FakeAnswer | undefined)[] = [];
  for (const job of repository.runs.flatMap((run) => run.failedJobs)) {
    const expanded = expandSecrets(await logOf(job.id));
    secrets.push(...expanded.secrets);
    logs.push(jobLogAnswer(expanded.log, job.id));
  }
  const github = createFakeGithub({
    answer: (request) =>
      logs.reduce<FakeAnswer | undefined>(
        (found, log) => found ?? log(request),
        undefined,
      ) ??
      failedRunsAnswer(runsOn(new URL(request.url).searchParams.get('branch')))(
        request,
      ),
  });
  return { ...github, secrets };
}
