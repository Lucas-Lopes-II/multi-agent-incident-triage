import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { GithubRequestError } from '../github/client.ts';
import { JobLogError } from '../job-log/load.ts';
import { MAX_RESULT_CHARS } from '../job-log/page.ts';
import { createLogger } from '../logging/logger.ts';
import { createGate, defineTool } from './gate.ts';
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
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  now?: () => number,
) {
  const lines: string[] = [];
  let ran = 0;
  const tool = defineTool({
    name: 'made_up_tool',
    inputSchema,
    resultSchema,
    run: (input) => {
      ran += 1;
      return Promise.resolve(run(input));
    },
  });
  const gate = createGate({
    session: createSession({ token: secret, fetch: createFakeGithub().fetch }),
    tools: [tool],
    allowedRepositories: ['Acme/Widgets'],
    logger: createLogger({
      destination: { write: (l: string) => lines.push(l) },
    }),
    ...(now ? { now } : {}),
  });
  return {
    gate,
    ran: () => ran,
    records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const ok = (text = 'hello'): Record<string, unknown> => ({
  formatVersion: 1,
  untrusted: { text },
});
const call = { repository: 'acme/widgets', jobId: 7 };

function errorOf(result: { structuredContent: Record<string, unknown> }) {
  return (result.structuredContent as { error: Record<string, unknown> }).error;
}

describe('createGate', () => {
  it('runs the tool and writes one record that names the repository as the settings spell it', async () => {
    const clock = [100, 142];
    const { gate, records } = setup(
      () => ok(),
      () => clock.shift() ?? 0,
    );

    const result = await gate.call('made_up_tool', call);

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(ok());
    expect(records()).toEqual([
      expect.objectContaining({
        event: 'tool.call.finished',
        level: 'info',
        tool: 'made_up_tool',
        repository: 'Acme/Widgets',
        outcome: 'ok',
        resultChars: result.content[0].text.length,
        durationMs: 42,
        callId: expect.any(String) as unknown,
      }),
    ]);
  });

  const T = 'made_up_tool';
  const typed = { repository: 'acme/widgets', jobId: secret, extra: secret };
  it.each([
    [
      'a repository that is not allowed',
      T,
      { ...call, repository: `evil/${secret}` },
      'repository-not-allowed',
      T,
      'not allowed',
    ],
    ['a missing repository', T, { jobId: 7 }, 'invalid-input', T, 'none'],
    [
      'a repository that is not text',
      T,
      { ...call, repository: 42 },
      'invalid-input',
      T,
      'none',
    ],
    [
      'arguments that are not an object',
      T,
      'acme/widgets',
      'invalid-input',
      T,
      'none',
    ],
    ['bad input', T, typed, 'invalid-input', T, 'Acme/Widgets'],
    [
      'an unknown tool',
      `${secret}_tool`,
      call,
      'unknown-tool',
      'unknown',
      'Acme/Widgets',
    ],
  ])(
    'refuses %s without running the tool, and never repeats what was typed',
    async (_name, tool, args, code, recordedTool, recordedRepository) => {
      const { gate, ran, records } = setup(() => ok());

      const result = await gate.call(tool, args);

      expect(errorOf(result)['code']).toBe(code);
      expect(ran()).toBe(0);
      expect(records()[0]).toMatchObject({
        tool: recordedTool,
        repository: recordedRepository,
        outcome: 'error',
        errorCode: code,
      });
      expect(JSON.stringify(records()) + JSON.stringify(result)).not.toContain(
        secret,
      );
    },
  );

  it.each<[string, () => Error, object]>([
    [
      'rate-limit',
      () => new GithubRequestError('rate-limit', { retryAfterSeconds: 30 }),
      { retryAfterSeconds: 30 },
    ],
    [
      'not-found',
      () => new GithubRequestError('not-found', { status: 404 }),
      {},
    ],
    ['job-running', () => new JobLogError('job-running'), {}],
  ])(
    'keeps the code, the message and the time to retry of a %s error',
    async (code, make, extra) => {
      const { gate, records } = setup(() => {
        throw make();
      });

      const result = await gate.call('made_up_tool', call);

      expect(errorOf(result)).toEqual({
        code,
        message: make().message,
        ...extra,
      });
      expect(records()[0]).toMatchObject({
        level: 'warn',
        outcome: 'error',
        errorCode: code,
        resultChars: result.content[0].text.length,
      });
    },
  );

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

  it('refuses a result that does not match its schema, and shows none of it', async () => {
    const { gate, records } = setup(() => ({
      formatVersion: 1,
      untrusted: { text: 5 },
      leaked: secret,
    }));

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)['code']).toBe('invalid-result');
    expect(records()[0]).toMatchObject({ errorCode: 'invalid-result' });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('counts the size on the final JSON: the limit passes, one character more does not', async () => {
    const overhead = JSON.stringify(ok('')).length;
    const fits = setup(() => ok('a'.repeat(MAX_RESULT_CHARS - overhead)));
    const over = setup(() => ok('a'.repeat(MAX_RESULT_CHARS - overhead + 1)));

    const passed = await fits.gate.call('made_up_tool', call);
    const refused = await over.gate.call('made_up_tool', call);

    expect(passed.isError).toBeUndefined();
    expect(passed.content[0].text).toHaveLength(MAX_RESULT_CHARS);
    expect(errorOf(refused)['code']).toBe('result-too-large');
    expect(over.records()[0]).toMatchObject({ errorCode: 'result-too-large' });
  });
});
