import { afterEach, describe, expect, it } from 'vitest';
import { jobLogAnswer } from '../support/fake-github.ts';
import { closeAndCheckRequests, connectTools, errorOf } from './tool-server.ts';

afterEach(closeAndCheckRequests);

const REPOSITORY = 'acme/widgets';

/** Arguments that work, for each tool. */
const GOOD_ARGUMENTS: Record<string, Record<string, unknown>> = {
  read_job_log: { repository: REPOSITORY, jobId: 42, startLine: 1 },
  search_job_log: { repository: REPOSITORY, jobId: 42, text: 'error' },
  explain_job: { repository: REPOSITORY, jobId: 42 },
  list_failed_runs: { repository: REPOSITORY, branch: 'main' },
};

// FR-003: values of the wrong type, negative, not whole, past what a number holds exactly, too
// long, or with nothing left once color codes and invisible characters are removed.
const BAD_VALUES: Record<string, unknown[]> = {
  repository: [42, null, [REPOSITORY], { owner: 'acme' }],
  jobId: ['42', 42.5, 0, -1, -42, 2 ** 53, 1e21, null, true, [42]],
  startLine: [0, -1, -200, 1.5, '1', 2 ** 53, 1e21, null],
  text: [
    '',
    'x'.repeat(201),
    '\u{1F600}'.repeat(201),
    '\u200b',
    '\u001b[31m',
    42,
  ],
  branch: ['', 'b'.repeat(256), 42, null],
};

// Each bad value in place of a good one, and a name that the schema doesn't have.
const BAD_CALLS = Object.entries(GOOD_ARGUMENTS).flatMap(([name, good]) => [
  ...Object.keys(good).flatMap((argument) =>
    (BAD_VALUES[argument] ?? []).map((value) => ({
      name,
      arguments: { ...good, [argument]: value },
    })),
  ),
  { name, arguments: { ...good, jobid: 42 } },
]);

describe('security: arguments that the schema refuses', () => {
  it('refuses each one with the fixed message, before any request to GitHub', async () => {
    const { client, requests, records } = await connectTools();

    const messages = new Set<string>();
    for (const call of BAD_CALLS) {
      const error = errorOf(await client.callTool(call));
      expect(error.code, JSON.stringify(call)).toBe('invalid-input');
      messages.add(error.message);
    }
    expect(messages.size).toBe(1);
    expect(requests).toHaveLength(0);
    expect(records.join('')).not.toContain('x'.repeat(201));
  });

  it('gives an empty page for a huge line number that the schema accepts', async () => {
    const { client } = await connectTools(jobLogAnswer('one\ntwo'));

    const result = await client.callTool({
      name: 'read_job_log',
      arguments: {
        repository: REPOSITORY,
        jobId: 42,
        startLine: Number.MAX_SAFE_INTEGER,
      },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      totalLines: 2,
      untrusted: { lines: [] },
    });
  });
});
