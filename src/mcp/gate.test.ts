import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { GithubRequestError } from '../github/client.ts';
import { JobLogError } from '../job-log/load.ts';
import { MAX_RESULT_CHARS } from '../job-log/page.ts';
import { createLogger } from '../logging/logger.ts';
import { createGate, type Tool, type ToolContext } from './gate.ts';
import { createSession } from './session.ts';

const secret = fakeSecrets.githubToken();
const inputSchema = z.object({
  // A default, as a real schema may fill a field in: a missing repository must still not run.
  repository: z.string().default('evil/other'),
  jobId: z.number().int().positive(),
});
const resultSchema = z.object({
  formatVersion: z.literal(1),
  untrusted: z.object({ text: z.string() }),
});

function setup(
  run: (
    input: unknown,
    context: ToolContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  now?: () => number,
) {
  const lines: string[] = [];
  let ran = 0;
  const tool: Tool = {
    name: 'made_up_tool',
    inputSchema,
    resultSchema,
    run: (input, context) => {
      ran += 1;
      return Promise.resolve(run(input, context));
    },
  };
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
  it('runs the tool, sends only the fields of its schema, and writes one record', async () => {
    const clock = [100, 142];
    const { gate, records } = setup(
      () => ({ ...ok(), leaked: secret }),
      () => clock.shift() ?? 0,
    );

    const result = await gate.call('made_up_tool', call);

    expect(result.isError).toBeUndefined();
    // A field that the result schema doesn't know is dropped, in the data and in the text.
    expect(result.structuredContent).toEqual(ok());
    expect(result.content[0].text).not.toContain(secret);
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

  it('gives each call its own id, and keeps working after an unexpected error', async () => {
    const outcomes = [() => Promise.reject(new Error('boom')), ok];
    const { gate, records } = setup(() => outcomes.shift()?.() ?? ok());

    await gate.call('made_up_tool', call);
    const second = await gate.call('made_up_tool', call);

    expect(second.isError).toBeUndefined();
    expect(new Set(records().map((r) => r['callId'])).size).toBe(2);
  });

  it('gives the tool the checked input and the repository as the settings spell it', async () => {
    const seen: unknown[] = [];
    const { gate } = setup((input, context) => {
      seen.push(input, context.repository);
      return ok();
    });

    await gate.call('made_up_tool', { ...call, extra: 'dropped' });

    expect(seen).toEqual([call, 'Acme/Widgets']);
  });

  const bad = { repository: 'acme/widgets', jobId: secret, extra: secret };
  const evil = { ...call, repository: `evil/${secret}` };
  it.each([
    [
      'a repository that is not allowed',
      evil,
      'repository-not-allowed',
      'not allowed',
    ],
    ['a missing repository', { jobId: 7 }, 'repository-not-allowed', 'none'],
    [
      'a repository that is not text',
      { ...call, repository: 42 },
      'invalid-input',
      'none',
    ],
    [
      'arguments that are not an object',
      'acme/widgets',
      'invalid-input',
      'none',
    ],
    ['null arguments', null, 'invalid-input', 'none'],
    ['bad input', bad, 'invalid-input', 'Acme/Widgets'],
    ['an unknown tool', call, 'unknown-tool', 'Acme/Widgets'],
  ])(
    'refuses %s without running the tool, and never repeats what was typed',
    async (_name, args, code, recordedRepository) => {
      const unknown = code === 'unknown-tool';
      const { gate, ran, records } = setup(() => ok());

      const result = await gate.call(
        unknown ? `${secret}_tool` : 'made_up_tool',
        args,
      );

      expect(errorOf(result)['code']).toBe(code);
      expect(ran()).toBe(0);
      // Our own words: a validator's message can quote the names that the caller typed.
      expect(errorOf(result)['message']).toMatch(
        code === 'invalid-input' ? /input schema\./ : /./,
      );
      expect(records()[0]).toMatchObject({
        tool: unknown ? 'unknown' : 'made_up_tool',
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
    // A quote takes two characters in the JSON: the plain text is shorter than its size.
    const quoted = (n: number) => '"'.repeat(n >> 1) + 'a'.repeat(n % 2);
    const fits = setup(() => ok(quoted(MAX_RESULT_CHARS - overhead)));
    const over = setup(() => ok(quoted(MAX_RESULT_CHARS - overhead + 1)));

    const passed = await fits.gate.call('made_up_tool', call);
    const refused = await over.gate.call('made_up_tool', call);

    expect(passed.isError).toBeUndefined();
    expect(passed.content[0].text).toHaveLength(MAX_RESULT_CHARS);
    expect(errorOf(refused)['code']).toBe('result-too-large');
    expect(over.records()[0]).toMatchObject({ errorCode: 'result-too-large' });
  });
});
