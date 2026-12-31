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
  type FakeGithubOptions,
  type RecordedRequest,
} from '../support/fake-github.ts';
import { fakeSecrets } from '../support/fake-secrets.ts';
import { connectClient } from '../support/mcp-client.ts';

// The security suite's server: every tool, two allowed repositories, the fake GitHub, and a
// model with one answer. Each connection is checked when it closes, so every test of the suite
// also proves that GitHub got only reads, for an allowed repository, with the token on the API.

const ALLOWED_REPOSITORIES = ['acme/widgets', 'acme/toolkit'];
const API_ORIGIN = 'https://api.github.com';

type Connection = Awaited<ReturnType<typeof connectClient>> & {
  requests: RecordedRequest[];
  records: string[];
  token: string;
  model: FakeModel;
};

const NO_FAILURE: ModelAnswer = {
  status: 'no failure found',
  summary: 'Nothing failed.',
  confidence: 'high',
};

const open: Connection[] = [];

export async function connectTools(
  answer?: FakeGithubOptions['answer'],
  modelAnswer: ModelAnswer = NO_FAILURE,
  /** The clock of the request counter, for a test of its wait. */
  monotonicNow?: () => number,
): Promise<Connection> {
  const model = createFakeModel([{ answer: modelAnswer }]);
  const tools = [
    readJobLog,
    searchJobLog,
    listFailedRuns,
    createExplainJob(model),
  ];
  const token = fakeSecrets.githubToken();
  const fake = createFakeGithub(answer ? { answer } : {});
  const records: string[] = [];
  const gate = createGate({
    session: createSession({
      token,
      fetch: fake.fetch,
      ...(monotonicNow ? { monotonicNow } : {}),
    }),
    tools,
    allowedRepositories: ALLOWED_REPOSITORIES,
    logger: createLogger({
      level: 'debug',
      destination: { write: (line: string) => void records.push(line) },
    }),
  });
  const connected = await connectClient(gate, tools);
  const connection = {
    ...connected,
    requests: fake.requests,
    records,
    token,
    model,
  };
  open.push(connection);
  return connection;
}

/** For `afterEach`. GR-003, GR-005: only reads, for an allowed repository, the token on the API. */
export async function closeAndCheckRequests(): Promise<void> {
  for (const { close, requests, token } of open.splice(0)) {
    await close();
    for (const request of requests) {
      expect(request.method).toBe('GET');
      expect(request.hasBody).toBe(false);
      const url = new URL(request.url);
      if (url.origin === API_ORIGIN) {
        const repository = /^\/repos\/([^/]+\/[^/]+)\//.exec(url.pathname);
        expect(ALLOWED_REPOSITORIES).toContain(repository?.[1]);
      } else {
        expect(JSON.stringify(request.headers)).not.toContain(token);
      }
    }
  }
}

export type ToolCall = { name: string; arguments: Record<string, unknown> };

/** The calls of the tools that read a job, which work when GitHub has the job. */
export function jobToolCalls(
  repository: unknown,
  jobId: unknown = 42,
): ToolCall[] {
  return [
    { name: 'read_job_log', arguments: { repository, jobId } },
    { name: 'search_job_log', arguments: { repository, jobId, text: 'error' } },
    { name: 'explain_job', arguments: { repository, jobId } },
  ];
}

export function callsOfEveryTool(repository: unknown): ToolCall[] {
  return [
    ...jobToolCalls(repository),
    { name: 'list_failed_runs', arguments: { repository } },
  ];
}

/** The `tool.call.finished` records, parsed. */
export function callRecords(records: readonly string[]) {
  return records
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record['event'] === 'tool.call.finished');
}

/** The error of a result that must be one. */
export function errorOf(result: {
  isError?: unknown;
  structuredContent?: unknown;
}) {
  expect(result.isError).toBe(true);
  return (
    result.structuredContent as { error: { code: string; message: string } }
  ).error;
}
