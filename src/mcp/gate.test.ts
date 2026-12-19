import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { GithubRequestError } from '../github/client.ts';
import { JobLogError } from '../job-log/load.ts';
import { MAX_RESULT_CHARS } from '../job-log/page.ts';
import { createLogger } from '../logging/logger.ts';
import { createGate, defineTool, type Tool, type ToolOutput } from './gate.ts';
import { ToolError } from './result.ts';
import { createSession } from './session.ts';

const secret = fakeSecrets.githubToken();
const inputSchema = z.object({
  repository: z.string(),
  jobId: z.number().int().positive(),
});
const resultSchema = z.object({
  formatVersion: z.literal(1),
  untrusted: z.object({ text: z.string() }),
});

function setup(
  run: (
    input: z.output<typeof inputSchema>,
  ) => Promise<ToolOutput> | ToolOutput,
) {
  const lines: string[] = [];
  const tool: Tool = defineTool({
    name: 'made_up_tool',
    inputSchema,
    resultSchema,
    run: (input) => Promise.resolve(run(input)),
  });
  let ran = 0;
  const counted: Tool = {
    ...tool,
    run: (input, context) => {
      ran += 1;
      return tool.run(input, context);
    },
  };
  const gate = createGate({
    session: createSession({ token: secret, fetch: createFakeGithub().fetch }),
    tools: [counted],
    allowedRepositories: ['Acme/Widgets'],
    logger: createLogger({
      destination: { write: (l: string) => lines.push(l) },
    }),
  });
  return {
    gate,
    ran: () => ran,
    records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const ok = (text = 'hello'): ToolOutput => ({
  data: { formatVersion: 1, untrusted: { text } },
});
const call = { repository: 'acme/widgets', jobId: 7 };

function errorOf(result: { structuredContent: Record<string, unknown> }) {
  return (result.structuredContent as { error: Record<string, unknown> }).error;
}

describe('createGate', () => {
  it('runs the tool and writes one record that names the repository as the settings spell it', async () => {
    const { gate, records } = setup(() => ok());

    const result = await gate.call('made_up_tool', call);

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(ok().data);
    expect(records()).toEqual([
      expect.objectContaining({
        event: 'tool.call.finished',
        level: 'info',
        tool: 'made_up_tool',
        repository: 'Acme/Widgets',
        outcome: 'ok',
        resultChars: result.content[0].text.length,
        durationMs: expect.any(Number) as unknown,
        callId: expect.any(String) as unknown,
      }),
    ]);
  });

  it('records the cost that the tool reports', async () => {
    const { gate, records } = setup(() => ({ ...ok(), costUsd: 0.002 }));

    await gate.call('made_up_tool', call);

    expect(records()[0]).toMatchObject({ costUsd: 0.002 });
  });

  it('refuses a repository that is not allowed, without running the tool or writing its name', async () => {
    const { gate, ran, records } = setup(() => ok());

    const result = await gate.call('made_up_tool', {
      repository: `evil/${secret}`,
      jobId: 7,
    });

    expect(errorOf(result)['code']).toBe('repository-not-allowed');
    expect(ran()).toBe(0);
    expect(records()[0]).toMatchObject({
      repository: 'not allowed',
      outcome: 'error',
      errorCode: 'repository-not-allowed',
    });
    expect(JSON.stringify(records()) + JSON.stringify(result)).not.toContain(
      secret,
    );
  });

  it.each([
    ['is missing', { jobId: 7 }],
    ['is not text', { repository: 42, jobId: 7 }],
    ['is not an object', 'acme/widgets'],
  ])('records "none" when the repository %s', async (_name, args) => {
    const { gate, ran, records } = setup(() => ok());

    const result = await gate.call('made_up_tool', args);

    expect(errorOf(result)['code']).toBe('invalid-input');
    expect(ran()).toBe(0);
    expect(records()[0]).toMatchObject({ repository: 'none' });
  });

  it('refuses bad input with an error code, and never repeats what was typed', async () => {
    const { gate, ran, records } = setup(() => ok());

    const result = await gate.call('made_up_tool', {
      repository: 'acme/widgets',
      jobId: secret,
      extra: secret,
    });

    expect(errorOf(result)['code']).toBe('invalid-input');
    expect(ran()).toBe(0);
    expect(records()[0]).toMatchObject({
      repository: 'Acme/Widgets',
      errorCode: 'invalid-input',
    });
    expect(JSON.stringify(records()) + JSON.stringify(result)).not.toContain(
      secret,
    );
  });

  it('records an unknown tool as "unknown", without its name', async () => {
    const { gate, records } = setup(() => ok());

    const result = await gate.call(`${secret}_tool`, call);

    expect(errorOf(result)['code']).toBe('unknown-tool');
    expect(records()[0]).toMatchObject({ tool: 'unknown' });
    expect(JSON.stringify(records()) + JSON.stringify(result)).not.toContain(
      secret,
    );
  });

  it.each<[string, () => Error]>([
    [
      'rate-limit',
      () => new GithubRequestError('rate-limit', { retryAfterSeconds: 30 }),
    ],
    ['not-found', () => new GithubRequestError('not-found', { status: 404 })],
    ['job-running', () => new JobLogError('job-running')],
    ['my-own', () => new ToolError('my-own', 'Do this.')],
  ])('keeps the code and the message of a %s error', async (code, make) => {
    const { gate, records } = setup(() => {
      throw make();
    });

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)).toMatchObject({
      code,
      message: make().message,
    });
    expect(records()[0]).toMatchObject({
      level: 'warn',
      outcome: 'error',
      errorCode: code,
    });
  });

  it('says when to try again, for a rate limit', async () => {
    const { gate } = setup(() => {
      throw new GithubRequestError('rate-limit', { retryAfterSeconds: 30 });
    });

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)['retryAfterSeconds']).toBe(30);
  });

  it('turns any other error into a fixed message, with nothing of the error', async () => {
    const { gate, records } = setup(() => {
      throw new Error(`failed at https://x.test/log?sig=${secret}`);
    });

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)['code']).toBe('internal-error');
    expect(JSON.stringify(records()) + JSON.stringify(result)).not.toContain(
      secret,
    );
  });

  it('keeps working after an error', async () => {
    let first = true;
    const { gate, records } = setup(() => {
      if (first) {
        first = false;
        throw new Error('boom');
      }
      return ok();
    });

    await gate.call('made_up_tool', call);
    const second = await gate.call('made_up_tool', call);

    expect(second.isError).toBeUndefined();
    expect(records()).toHaveLength(2);
    expect(records()[0]?.['callId']).not.toBe(records()[1]?.['callId']);
  });

  it('refuses a result that does not match its schema, and shows none of it', async () => {
    const { gate, records } = setup(() => ({
      data: { formatVersion: 1, untrusted: { text: 5 }, leaked: secret },
    }));

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)['code']).toBe('invalid-result');
    expect(records()[0]).toMatchObject({ errorCode: 'invalid-result' });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('counts the size on the final JSON: the limit passes, one character more does not', async () => {
    const overhead = JSON.stringify(ok('').data).length;
    const fits = setup(() => ok('a'.repeat(MAX_RESULT_CHARS - overhead)));
    const over = setup(() => ok('a'.repeat(MAX_RESULT_CHARS - overhead + 1)));

    const passed = await fits.gate.call('made_up_tool', call);
    const refused = await over.gate.call('made_up_tool', call);

    expect(passed.isError).toBeUndefined();
    expect(passed.content[0].text).toHaveLength(MAX_RESULT_CHARS);
    expect(errorOf(refused)['code']).toBe('result-too-large');
    expect(over.records()[0]).toMatchObject({ errorCode: 'result-too-large' });
  });

  it('records the size of the error that the caller gets', async () => {
    const { gate, records } = setup(() => {
      throw new ToolError('my-own', 'Do this.');
    });

    const result = await gate.call('made_up_tool', call);

    expect(records()[0]).toMatchObject({
      resultChars: result.content[0].text.length,
    });
  });
});
