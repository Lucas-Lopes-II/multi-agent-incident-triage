import { execFile } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { MAX_LOG_BYTES } from '../../src/input/read-log.ts';

// Saves the job logs of one failure zoo run as eval cases: <job>.log and <job>.json, the label.

const USAGE = 'Usage: node evals/001-log-explainer/download.ts <run id>';

/** Gets a path below the repository's Actions API, such as `jobs/1/logs`. */
type GetFromActions = (path: string) => Promise<Buffer>;

const Job = z.object({
  id: z.number().int(),
  // It becomes a file name, so it must not be able to point outside the folder.
  name: z.string().regex(/^[a-z0-9-]+$/),
  // Logs of other workflows can hold real secrets, so only the zoo's logs become cases.
  workflow_name: z.literal('Failure zoo (expected to fail)'),
  conclusion: z.enum(['success', 'failure']),
});
type Job = z.infer<typeof Job>;

const RunJobs = z.object({ jobs: z.array(Job).min(1) });

/** Saves every job of the run, except the ones that already have a label in the folder. */
export async function downloadCases(
  runId: string,
  folder: string,
  get: GetFromActions,
): Promise<{ saved: string[]; kept: string[] }> {
  const jobs = await listJobs(runId, get);
  await mkdir(folder, { recursive: true });
  const existing = await readdir(folder);

  const saved: string[] = [];
  const kept: string[] = [];
  for (const job of jobs) {
    // A label is written by hand, and its cause lines only fit the log it was written for.
    if (existing.includes(`${job.name}.json`)) {
      kept.push(job.name);
      continue;
    }
    const log = await get(`jobs/${String(job.id)}/logs`);
    await writeFile(join(folder, `${job.name}.log`), log);
    await writeFile(
      join(folder, `${job.name}.json`),
      `${JSON.stringify(labelSkeleton(job), null, 2)}\n`,
    );
    saved.push(job.name);
  }
  return { saved, kept };
}

async function listJobs(runId: string, get: GetFromActions): Promise<Job[]> {
  const answer = await get(`runs/${runId}/jobs?per_page=100`);
  const result = RunJobs.safeParse(JSON.parse(answer.toString('utf8')));
  if (!result.success) {
    throw new Error(
      `Run ${runId} is not a finished run of the failure zoo:\n${z.prettifyError(result.error)}`,
    );
  }
  return result.data.jobs;
}

/** The maintainer replaces every null, and adds the cause lines and tags. */
function labelSkeleton({ conclusion }: Job) {
  return conclusion === 'success'
    ? { status: 'no failure found', tags: [] }
    : {
        status: 'failure found',
        category: null,
        causeLines: [],
        explanation: null,
        tags: [],
      };
}

async function getWithGh(path: string): Promise<Buffer> {
  try {
    // gh fills in {owner} and {repo} from the git remote of the folder it runs in.
    const { stdout } = await promisify(execFile)(
      'gh',
      ['api', `repos/{owner}/{repo}/actions/${path}`],
      {
        cwd: import.meta.dirname,
        encoding: 'buffer',
        maxBuffer: MAX_LOG_BYTES,
      },
    );
    return stdout;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error(
        'The GitHub CLI (gh) is not installed. Install it from https://cli.github.com, then run ' +
          '"gh auth login".',
        { cause: error },
      );
    }
    throw error;
  }
}

async function main(args: string[]): Promise<void> {
  const [runId, ...extra] = args;
  if (runId === undefined || extra.length > 0 || !/^\d+$/.test(runId)) {
    throw new Error(`Give one run id, the number in the run's URL.\n${USAGE}`);
  }
  const folder = join(import.meta.dirname, 'cases');
  const { saved, kept } = await downloadCases(runId, folder, getWithGh);
  console.log(`Saved ${String(saved.length)} cases: ${saved.join(', ')}`);
  if (kept.length > 0) {
    console.log(
      `Kept ${String(kept.length)} cases that already have a label: ${kept.join(', ')}. ` +
        'To download one again, delete its .log and .json first.',
    );
  }
  console.log('Review every log before you commit it.');
}

// The tests import this file, and that must not start a download.
if (process.argv[1] === import.meta.filename) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
