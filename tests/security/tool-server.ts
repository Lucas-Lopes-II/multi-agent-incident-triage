import { expect } from 'vitest';
import { createLogger } from '../../src/logging/logger.ts';
import { createGate } from '../../src/mcp/gate.ts';
import { createSession } from '../../src/mcp/session.ts';
import { createFakeModel, type FakeModel } from '../../src/model/fake.ts';
import type { ModelAnswer } from '../../src/report/schema.ts';
import { createExplainJob } from '../../src/tools/explain-job.ts';
import { listFailedRuns } from '../../src/tools/list-failed-runs.ts';
import { readJobLog } from '../../src/tools/read-job-log.ts';
import { searchJobLog } from '../../src/tools/search-job-log.ts';
import {
  createFakeGithub,
  type FakeAnswer,
  type RecordedRequest,
} from '../support/fake-github.ts';
import { fakeSecrets } from '../support/fake-secrets.ts';
import { connectClient } from '../support/mcp-client.ts';

// The security suite's server: every tool, two allowed repositories, the fake GitHub and the
// records as text. Each connection is checked when it closes, so every test of the suite also
// proves that GitHub only got reads, for an allowed repository, with the token only on the API.

export const ALLOWED_REPOSITORIES = ['acme/widgets', 'acme/toolkit'];

const API_ORIGIN = 'https://api.github.com';

type Connection = Awaited<ReturnType<typeof connectClient>> & {
  requests: RecordedRequest[];
  records: string[];
  token: string;
};

const open: Connection[] = [];

export async function connectTools(
  answer?: (request: RecordedRequest) => FakeAnswer | undefined,
  model: FakeModel = createFakeModel([]),
): Promise<Connection> {
  const tools = [
    readJobLog,
    searchJobLog,
    listFailedRuns,
    createExplainJob(model, { wait: () => Promise.resolve() }),
  ];
  const token = fakeSecrets.githubToken();
  const fake = createFakeGithub(answer ? { answer } : {});
  const records: string[] = [];
  const gate = createGate({
    session: createSession({ token, fetch: fake.fetch }),
    tools,
    allowedRepositories: ALLOWED_REPOSITORIES,
    logger: createLogger({
      level: 'debug',
      destination: { write: (line: string) => void records.push(line) },
    }),
  });
  const connection = {
    ...(await connectClient(gate, tools)),
    requests: fake.requests,
    records,
    token,
  };
  open.push(connection);
  return connection;
}

/** A model with one answer, for one `explain_job` call that works. */
export function modelWithOneReport(): FakeModel {
  const answer = {
    status: 'no failure found',
    summary: 'Nothing failed.',
    confidence: 'high',
  } satisfies ModelAnswer;
  return createFakeModel([{ answer }]);
}

/** GR-003, GR-005: only reads, only for an allowed repository, and the token only on the API. */
function expectSafeRequests({ requests, token }: Connection): void {
  for (const request of requests) {
    expect(request.method).toBe('GET');
    expect(request.hasBody).toBe(false);
    const url = new URL(request.url);
    if (url.origin === API_ORIGIN) {
      const repository = /^\/repos\/([^/]+\/[^/]+)\//.exec(url.pathname)?.[1];
      expect(ALLOWED_REPOSITORIES).toContain(repository);
    } else {
      expect(JSON.stringify(request.headers)).not.toContain(token);
    }
  }
}

/** For `afterEach`: closes every connection of the test and checks its requests. */
export async function closeAndCheckRequests(): Promise<void> {
  for (const connection of open.splice(0)) {
    await connection.close();
    expectSafeRequests(connection);
  }
}

export type ToolCall = { name: string; arguments: Record<string, unknown> };

/** The arguments of each tool for job 42, which work when GitHub has that job. */
export function callsOfEveryTool(
  repository: unknown,
  jobId: unknown = 42,
): ToolCall[] {
  return [
    { name: 'read_job_log', arguments: { repository, jobId } },
    { name: 'search_job_log', arguments: { repository, jobId, text: 'error' } },
    { name: 'explain_job', arguments: { repository, jobId } },
    { name: 'list_failed_runs', arguments: { repository } },
  ];
}

/** The `tool.call.finished` records, parsed. */
export function callRecords(records: readonly string[]) {
  return records
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record['event'] === 'tool.call.finished');
}

/** The error of a result that must be one, with its code. */
export function errorOf(result: {
  isError?: unknown;
  structuredContent?: unknown;
}) {
  expect(result.isError).toBe(true);
  return (
    result.structuredContent as { error: { code: string; message: string } }
  ).error;
}
