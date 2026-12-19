import { JobAnswer } from '../github/answers.ts';
import { GithubRequestError, type GithubClient } from '../github/client.ts';
import { decodeLog, LogInputError } from '../input/read-log.ts';
import { redactLog, type RedactedLog } from '../redaction/redact.ts';

export type JobLogFailure =
  | 'job-not-found'
  | 'job-running'
  | 'unexpected-answer'
  | 'log-not-text'
  | 'log-empty';

const MESSAGES: Record<JobLogFailure, string> = {
  // The same text for a job that does not exist, one that belongs to another repository and
  // one whose log is gone: the caller cannot tell them apart (FR-008).
  'job-not-found':
    'GitHub did not find this job in this repository. Check the job id and the repository.',
  'job-running':
    'This job has not finished, so its log is not complete. Try again when it ends.',
  'unexpected-answer':
    'GitHub sent an answer about the job that this server cannot read. Try again later.',
  'log-not-text': 'The log of this job is not UTF-8 text.',
  'log-empty': 'The log of this job is empty.',
};

/** Every message is written here, so none holds text from GitHub or from the log. */
export class JobLogError extends Error {
  readonly failure: JobLogFailure;

  constructor(failure: JobLogFailure) {
    super(MESSAGES[failure]);
    this.name = 'JobLogError';
    this.failure = failure;
  }
}

const JOB_URL =
  /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/actions\/jobs\/(\d+)$/;

/** True when the URL that GitHub gave for the job is the one that we asked for. */
function isThisJob(url: string, repository: string, jobId: number): boolean {
  const match = JOB_URL.exec(url);
  if (match === null) return false;
  const [, owner = '', name = '', id = ''] = match;
  return (
    `${owner}/${name}`.toLowerCase() === repository.toLowerCase() &&
    id === String(jobId)
  );
}

/** A 404 is the same answer as a job of another repository. Other failures pass through. */
async function orJobNotFound<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof GithubRequestError && error.failure === 'not-found') {
      throw new JobLogError('job-not-found');
    }
    throw error;
  }
}

async function readJob(
  client: Pick<GithubClient, 'get'>,
  owner: string,
  name: string,
  jobId: number,
): Promise<JobAnswer> {
  const answer = await orJobNotFound(
    client.get(['repos', owner, name, 'actions', 'jobs', String(jobId)]),
  );
  const job = JobAnswer.safeParse(answer);
  if (!job.success) throw new JobLogError('unexpected-answer');
  return job.data;
}

function decode(bytes: Uint8Array): string {
  try {
    return decodeLog(bytes);
  } catch (error) {
    if (error instanceof LogInputError) {
      // The messages of `decodeLog` speak of a file, which a job's log is not.
      throw new JobLogError(
        error.problem === 'empty' ? 'log-empty' : 'log-not-text',
      );
    }
    throw error;
  }
}

/**
 * Loads the log of a finished job and redacts it. `repository` is `owner/name`, as the
 * settings spell it. The original text lives only in this function, and only a `RedactedLog`
 * leaves it. Nothing is written to disk.
 */
export async function loadJobLog(
  client: Pick<GithubClient, 'get' | 'downloadLog'>,
  repository: string,
  jobId: number,
): Promise<RedactedLog> {
  const [owner = '', name = ''] = repository.split('/');
  const job = await readJob(client, owner, name, jobId);

  // GitHub answers 404 for a job of another repository, but its documentation does not promise
  // it, so the repository in the answer is compared too (FR-008).
  if (!isThisJob(job.url, repository, jobId) || job.id !== jobId) {
    throw new JobLogError('job-not-found');
  }
  if (job.status !== 'completed') throw new JobLogError('job-running');

  const bytes = await orJobNotFound(client.downloadLog([owner, name], jobId));
  return redactLog(decode(bytes));
}
