import { createGithubClient, type GithubClient } from '../github/client.ts';
import {
  createRequestLimit,
  monotonicClock,
  type RequestLimit,
} from '../github/request-limit.ts';
import { createLogCache, type LogCache } from '../job-log/cache.ts';
import { loadJobLog } from '../job-log/load.ts';
import type { Report } from '../report/schema.ts';

/**
 * NFR-002: the places of the session's explanations that called the model, or still may, and
 * the report of each job, kept once it is made or while it is being made. A failed one is not
 * kept, so asking again tries again.
 */
export type Explanations = {
  held: number;
  reports: Map<string, Promise<Report>>;
};

/**
 * The state of one session (plan: "the state of a session is one object"): the GitHub client,
 * the request counter that the client uses, the cache of redacted logs and the explanations. The
 * entry point makes one, so for a user a session is one process. Tests and the eval make one each.
 */
export type Session = {
  readonly github: GithubClient;
  readonly requests: RequestLimit;
  readonly logs: LogCache;
  readonly explanations: Explanations;
};

export type SessionOptions = {
  token: string;
  /** Tests replace the network with a fake. The default is the global fetch. */
  fetch?: typeof fetch;
  /** The clock of the request counter. It must never go back. */
  monotonicNow?: () => number;
};

export function createSession(options: SessionOptions): Session {
  const requests = createRequestLimit(options.monotonicNow ?? monotonicClock);
  const github = createGithubClient({
    token: options.token,
    requestLimit: requests,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const logs = createLogCache({
    load: (repository, jobId) => loadJobLog(github, repository, jobId),
  });
  return {
    github,
    requests,
    logs,
    explanations: { held: 0, reports: new Map() },
  };
}
