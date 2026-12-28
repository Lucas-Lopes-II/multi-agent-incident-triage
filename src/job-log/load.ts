import { JobAnswer } from '../github/answers.ts';
import { GithubRequestError, type GithubClient } from '../github/client.ts';
import { decodeLog, LogInputError } from '../input/read-log.ts';
import {
  RedactionError,
  redactLog,
  type RedactedLog,
} from '../redaction/redact.ts';

/** The job and its log. The download comes from another host, so it doesn't count (NFR-004). */
const MAX_REQUESTS = 2;

export type JobLogFailure =
  | 'job-not-found'
  | 'job-running'
  | 'log-missing'
  | 'unexpected-answer'
  | 'log-not-text'
  | 'log-empty'
  | 'log-too-large'
  | 'redaction-failed';

const MESSAGES: Record<JobLogFailure, string> = {
  // The same text for a job that does not exist and one that belongs to another repository:
  // the caller cannot tell them apart (FR-008). GitHub also answers 404 for a private
  // repository that the token cannot see, so the text says to check the token.
  'job-not-found':
    'GitHub did not find this job in this repository. Check the job id, the repository and the access of the token.',
  'job-running':
    'This job has not finished, so its log is not complete. Try again when it ends.',
  // GitHub gave the job, and its repository was checked: only the log is missing. A job that
  // was skipped, or cancelled before it started, has none.
  'log-missing':
    'GitHub has no log for this job. A job that was skipped, or cancelled before it started, has none. Choose a job that ran.',
  'unexpected-answer':
    'GitHub sent an answer about the job that this server cannot read. Try again later.',
  'log-not-text':
    'The log of this job is not UTF-8 text, so this server cannot read it. Open the job on GitHub instead.',
  'log-empty':
    'The log of this job is empty, so there is nothing to read. Open the job on GitHub instead.',
  // GitHub's client has the same code for a log over 50 MB, with its own message (FR-011).
  'log-too-large':
    'Hiding the secrets of this log made it larger than 100 MB, which is the limit. This server cannot read it: open the job on GitHub instead.',
  'redaction-failed':
    'The secrets of this log could not be hidden, so the log is not used. Trying again will not help: open the job on GitHub instead.',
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

/** A 404 from `work` becomes a `JobLogError` with this `failure`. Other failures pass through. */
async function on404<T>(work: Promise<T>, failure: JobLogFailure): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof GithubRequestError && error.failure === 'not-found') {
      throw new JobLogError(failure);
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
  const answer = await on404(
    client.get(['repos', owner, name, 'actions', 'jobs', String(jobId)]),
    'job-not-found',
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

function redactJobLog(text: string): RedactedLog {
  try {
    return redactLog(text);
  } catch (error) {
    // Without the cause, which keeps the characters of the log in memory.
    throw new JobLogError(
      error instanceof RedactionError && error.problem === 'too-large'
        ? 'log-too-large'
        : 'redaction-failed',
    );
  }
}

/**
 * Loads the log of a finished job and redacts it. `repository` is `owner/name`, as the
 * settings spell it. The original text lives only in this function, and only a `RedactedLog`
 * leaves it. Nothing is written to disk.
 */
export async function loadJobLog(
  client: Pick<GithubClient, 'forCall'>,
  repository: string,
  jobId: number,
): Promise<RedactedLog> {
  const [owner = '', name = ''] = repository.split('/');
  const call = client.forCall(MAX_REQUESTS);
  const job = await readJob(call, owner, name, jobId);

  // GitHub answers 404 for a job of another repository, but its documentation does not promise
  // it, so the repository in the answer is compared too (FR-008).
  if (!isThisJob(job.url, repository, jobId) || job.id !== jobId) {
    throw new JobLogError('job-not-found');
  }
  if (job.status !== 'completed') throw new JobLogError('job-running');

  // The job exists and is ours, so a 404 here means that it has no log.
  const bytes = await on404(
    call.downloadLog([owner, name], jobId),
    'log-missing',
  );
  return redactJobLog(decode(bytes));
}
