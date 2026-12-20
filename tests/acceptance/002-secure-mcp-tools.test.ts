import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logging/logger.ts';
import { createGate } from '../../src/mcp/gate.ts';
import { createSession } from '../../src/mcp/session.ts';
import { readJobLog } from '../../src/tools/read-job-log.ts';
import { createFakeGithub, jobLogAnswer } from '../support/fake-github.ts';
import { fakeSecrets } from '../support/fake-secrets.ts';
import { connectClient } from '../support/mcp-client.ts';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe('spec 002, story 1', () => {
  it('scenario 2: reads one page of a log with line numbers, the total and the neighbour pages', async () => {
    const log = Array.from(
      { length: 450 },
      (_, i) => `output ${String(i + 1)}`,
    );
    const gate = createGate({
      session: createSession({
        token: fakeSecrets.githubToken(),
        fetch: createFakeGithub({ answer: jobLogAnswer(log.join('\n')) }).fetch,
      }),
      tools: [readJobLog],
      allowedRepositories: ['acme/widgets'],
      logger: createLogger({ destination: { write: () => undefined } }),
    });
    const { client, close } = await connectClient(gate, [readJobLog]);
    closers.push(close);

    const result = await client.callTool({
      name: 'read_job_log',
      arguments: { repository: 'acme/widgets', jobId: 42, startLine: 201 },
    });

    expect(result.isError).not.toBe(true);
    const page = result.structuredContent as {
      untrusted: { lines: { line: number; text: string }[] };
    };
    expect(page.untrusted.lines).toHaveLength(200);
    expect(page.untrusted.lines[0]).toEqual({ line: 201, text: 'output 201' });
    expect(result.structuredContent).toMatchObject({
      totalLines: 450,
      previousPageStart: 1,
      nextPageStart: 401,
    });
  });
});
