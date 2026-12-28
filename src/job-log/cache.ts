import { MAX_REDACTED_BYTES, type RedactedLog } from '../redaction/redact.ts';
import { JobLogError, type JobLogFailure } from './load.ts';

/** FR-012: the most redacted text that a session keeps. A log that redaction accepts always fits. */
export const DEFAULT_CACHE_BYTES = MAX_REDACTED_BYTES;

/** The same text fails in redaction each time, so another download can't help. */
const FAILS_EACH_TIME: readonly JobLogFailure[] = [
  'log-too-large',
  'redaction-failed',
];

export type LogCache = {
  /**
   * The log of a job: from memory if it is there, otherwise loaded once. A log that redaction
   * refused gives the same error again. `repository` is the name as the settings spell it, which
   * the allowed list returns. The key ignores case, but `toLowerCase()` also turns a look-alike
   * such as the Kelvin sign into `k`, so a name that did not come from that list could reach the
   * log of a real one.
   */
  get: (repository: string, jobId: number) => Promise<RedactedLog>;
  /** The bytes of text that the cache holds now. */
  size: () => number;
};

type Options = {
  maxBytes?: number;
  load: (repository: string, jobId: number) => Promise<RedactedLog>;
};

/**
 * Keeps redacted logs in memory only, and drops the least recently used one first (FR-012).
 * The key holds the repository and the job id, so a log is never read through another
 * repository (FR-008). The size is that of the text in UTF-8, as the plan sets it. The array of
 * lines is not counted, and it can take more room than the text when the lines are very short.
 */
export function createLogCache({
  maxBytes = DEFAULT_CACHE_BYTES,
  load,
}: Options): LogCache {
  // A Map walks its keys in the order they were added, so the first key is the oldest use.
  const logs = new Map<string, { log: RedactedLog; bytes: number }>();
  // Only the name of the failure: an error keeps values of the functions that it went through, and
  // one of redaction kept the characters of the log in memory.
  const failures = new Map<string, JobLogFailure>();
  const loading = new Map<string, Promise<RedactedLog>>();
  let total = 0;

  function keep(key: string, log: RedactedLog): void {
    const bytes = Buffer.byteLength(log.text, 'utf8');
    // A log that can never fit would empty the cache for nothing.
    if (bytes > maxBytes) return;
    logs.set(key, { log, bytes });
    total += bytes;
    for (const [oldest, entry] of logs) {
      if (total <= maxBytes) break;
      logs.delete(oldest);
      total -= entry.bytes;
    }
  }

  return {
    get(repository, jobId) {
      // GitHub does not tell repositories apart by case, so neither does the key.
      const key = `${repository.toLowerCase()}#${String(jobId)}`;

      const hit = logs.get(key);
      if (hit !== undefined) {
        logs.delete(key);
        logs.set(key, hit);
        return Promise.resolve(hit.log);
      }

      const failure = failures.get(key);
      if (failure !== undefined) {
        return Promise.reject(new JobLogError(failure));
      }

      const pending = loading.get(key);
      if (pending !== undefined) return pending;

      const started = load(repository, jobId).then(
        (log) => {
          loading.delete(key);
          keep(key, log);
          return log;
        },
        (error: unknown) => {
          loading.delete(key);
          if (
            error instanceof JobLogError &&
            FAILS_EACH_TIME.includes(error.failure)
          ) {
            failures.set(key, error.failure);
          }
          throw error;
        },
      );
      loading.set(key, started);
      return started;
    },
    size: () => total,
  };
}
