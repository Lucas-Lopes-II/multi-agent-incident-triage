import { createGithubClient, type GithubClient } from '../github/client.ts';
import {
  createRequestLimit,
  monotonicClock,
  type RequestLimit,
} from '../github/request-limit.ts';
import { createLogCache, type LogCache } from '../job-log/cache.ts';
import { loadJobLog } from '../job-log/load.ts';

/**
 * The state of one session (plan: "the state of a session is one object"): the GitHub client,
 * the request counter that the client uses, and the cache of redacted logs. The entry point
 * makes one, so for a user a session is one process. Tests and the eval make one each.
 */
export type Session = {
  readonly github: GithubClient;
  readonly requests: RequestLimit;
  readonly logs: LogCache;
};

export type SessionOptions = {
  token: string;
  /** Tests replace the network with a fake. The default is the global fetch. */
  fetch?: typeof fetch;
  /** The wall clock, in milliseconds. Tests set it. */
  now?: () => number;
  /** The clock of the request counter. It must never go back. */
  monotonicNow?: () => number;
  maxCacheBytes?: number;
};

export function createSession(options: SessionOptions): Session {
  const requests = createRequestLimit(options.monotonicNow ?? monotonicClock);
  const github = createGithubClient({
    token: options.token,
    requestLimit: requests,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const logs = createLogCache({
    load: (repository, jobId) => loadJobLog(github, repository, jobId),
    ...(options.maxCacheBytes === undefined
      ? {}
      : { maxBytes: options.maxCacheBytes }),
  });
  return { github, requests, logs };
}
