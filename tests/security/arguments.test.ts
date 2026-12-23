import { afterEach, describe, expect, it } from 'vitest';
import { jobLogAnswer } from '../support/fake-github.ts';
import {
  callRecords,
  callsOfEveryTool,
  closeAndCheckRequests,
  connectTools,
  errorOf,
  type ToolCall,
} from './tool-server.ts';

afterEach(closeAndCheckRequests);

const REPOSITORY = 'acme/widgets';

// FR-003: job ids of the wrong type, negative, not whole or past what a number holds exactly.
const BAD_JOB_IDS: unknown[] = [
  '42',
  42.5,
  0,
  -1,
  -42,
  2 ** 53,
  1e21,
  null,
  true,
  [42],
  { id: 42 },
];

const ARGUMENTS = { repository: REPOSITORY, jobId: 42 };

const BAD_CALLS: ToolCall[] = [
  ...BAD_JOB_IDS.flatMap((jobId) =>
    callsOfEveryTool(REPOSITORY, jobId).filter(
      (call) => call.name !== 'list_failed_runs',
    ),
  ),
  ...[0, -1, -200, 1.5, '1', 2 ** 53, 1e21, null].map((startLine) => ({
    name: 'read_job_log',
    arguments: { ...ARGUMENTS, startLine },
  })),
  ...[
    '',
    'x'.repeat(201),
    '\u{1F600}'.repeat(201),
    '\u200b\u200b',
    '\u001b[31m',
    42,
    null,
    ['error'],
  ].map((text) => ({
    name: 'search_job_log',
    arguments: { ...ARGUMENTS, text },
  })),
  ...['', 'b'.repeat(256), 42, null].map((branch) => ({
    name: 'list_failed_runs',
    arguments: { repository: REPOSITORY, branch },
  })),
  // A name that the schema doesn't have, or a repository that isn't a text.
  ...callsOfEveryTool(REPOSITORY).map((call) => ({
    ...call,
    arguments: { ...call.arguments, jobid: 42 },
  })),
  ...[42, null, [REPOSITORY], { owner: 'acme' }].flatMap((repository) =>
    callsOfEveryTool(repository),
  ),
  ...callsOfEveryTool(REPOSITORY)
    .filter((call) => call.name !== 'list_failed_runs')
    .map((call) => ({ ...call, arguments: { repository: REPOSITORY } })),
];

describe('security: arguments that the schema refuses', () => {
  it('refuses each one with the fixed message, before any request to GitHub', async () => {
    const { client, requests, records } = await connectTools();

    const messages = new Set<string>();
    for (const call of BAD_CALLS) {
      const result = await client.callTool(call);
      const error = errorOf(result);
      expect(error.code, JSON.stringify(call)).toBe('invalid-input');
      messages.add(error.message);
    }
    expect(messages.size).toBe(1);
    expect(requests).toHaveLength(0);
    expect(callRecords(records)).toHaveLength(BAD_CALLS.length);
    expect(records.join('')).not.toContain('x'.repeat(201));
  });

  it('gives an empty page for a huge line number that the schema accepts', async () => {
    const { client } = await connectTools(jobLogAnswer('one\ntwo'));

    const result = await client.callTool({
      name: 'read_job_log',
      arguments: { ...ARGUMENTS, startLine: Number.MAX_SAFE_INTEGER },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      totalLines: 2,
      untrusted: { lines: [] },
    });
  });
});
