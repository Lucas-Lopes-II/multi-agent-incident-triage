import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { GithubRequestError } from '../github/client.ts';
import { JobLogError } from '../job-log/load.ts';
import { MAX_RESULT_CHARS } from '../job-log/page.ts';
import { createLogger } from '../logging/logger.ts';
import { createGate, type Tool, type ToolContext } from './gate.ts';
import { ToolError } from './result.ts';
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
  recordsCost = false,
) {
  const lines: string[] = [];
  let ran = 0;
  let broken = false;
  const tool: Tool = {
    name: 'made_up_tool',
    recordsCost,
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
      destination: {
        write: (l: string) => {
          if (broken) throw new Error(`disk full ${secret}`);
          lines.push(l);
        },
      },
    }),
    ...(now ? { now } : {}),
  });
  const records = () =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return {
    gate,
    ran: () => ran,
    breakLog: () => {
      broken = true;
    },
    records,
    /** Every way a call ends leaves exactly one record. */
    record: () => {
      expect(records()).toHaveLength(1);
      return records()[0];
    },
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
    const ids = records().map((r) => r['callId']);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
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
    ['not allowed', evil, 'repository-not-allowed', 'not allowed'],
    ['missing', { jobId: 7 }, 'repository-not-allowed', 'none'],
    ['not text', { ...call, repository: 42 }, 'invalid-input', 'none'],
    ['not an object', 'acme/widgets', 'invalid-input', 'none'],
    ['null', null, 'invalid-input', 'none'],
    ['bad input', bad, 'invalid-input', 'Acme/Widgets'],
    ['unknown tool', call, 'unknown-tool', 'Acme/Widgets'],
  ])(
    'refuses the call (%s) without running the tool, and never repeats what was typed',
    async (_name, args, code, recordedRepository) => {
      const unknown = code === 'unknown-tool';
      const { gate, ran, record, records } = setup(() => ok());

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
      expect(record()).toMatchObject({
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

  it('says who can change the list of repositories, and asks the caller for nothing (GR-002)', async () => {
    const { gate } = setup(() => ok());

    const result = await gate.call('made_up_tool', evil);

    // The whole text, because any added advice would back a log that asks for the repository.
    expect(errorOf(result)).toEqual({
      code: 'repository-not-allowed',
      message:
        'This repository is not on the list that this server may read. Only the person who runs the server can change that list.',
    });
  });

  it.each<[string, () => Error, object]>([
    [
      'rate-limit',
      () => new GithubRequestError('rate-limit', { retryAfterSeconds: 30 }),
      { retryAfterSeconds: 30 },
    ],
    ['not-found', () => new GithubRequestError('not-found'), {}],
    ['job-running', () => new JobLogError('job-running'), {}],
  ])(
    'keeps the code, the message and the time to retry of a %s error',
    async (code, make, extra) => {
      const { gate, record } = setup(() => {
        throw make();
      });

      const result = await gate.call('made_up_tool', call);

      expect(errorOf(result)).toEqual({
        code,
        message: make().message,
        ...extra,
      });
      expect(record()).toMatchObject({
        level: 'warn',
        outcome: 'error',
        errorCode: code,
        resultChars: result.content[0].text.length,
      });
    },
  );

  it('turns any other error into a fixed message, and records only its name', async () => {
    const { gate, record, records } = setup(() => {
      throw new TypeError(`failed at https://x.test/log?sig=${secret}`);
    });

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)).toMatchObject({
      code: 'internal-error',
      message: expect.stringContaining('Try again later') as unknown,
    });
    expect(record()).toMatchObject({
      outcome: 'error',
      errorCode: 'internal-error',
      error: 'TypeError',
    });
    expect(JSON.stringify(records()) + JSON.stringify(result)).not.toContain(
      secret,
    );
  });

  const named = (name: unknown) =>
    Object.defineProperty(new Error('x'), 'name', { value: name });
  it.each([
    ['a token', () => named(secret)],
    // The digit is fixed, because a random token can have none.
    ['a token that ends like an error', () => named(`${secret}1Error`)],
    ['more than one line', () => named(`Error\n${secret}\nTypeError`)],
    ['an object', () => named({ secret, toString: () => 'TypeError' })],
    ['one character too long', () => named(`${'a'.repeat(61)}Error`)],
    [
      'impossible to read',
      () =>
        Object.defineProperty(new Error('x'), 'name', {
          get: () => {
            throw new Error(secret);
          },
        }),
    ],
    ['missing, because it is a text', () => secret as unknown as Error],
  ])(
    'records `unknown` for an error whose name is %s',
    async (_name, make: () => Error) => {
      const { gate, record } = setup(() => {
        throw make();
      });

      const result = await gate.call('made_up_tool', call);

      expect(errorOf(result)['code']).toBe('internal-error');
      expect(record()).toMatchObject({ error: 'unknown' });
      expect(JSON.stringify([record(), result])).not.toContain(secret);
    },
  );

  it.each([
    ['worked', 'made_up_tool'],
    ['had already failed', 'other_tool'],
  ])(
    'answers with the error that asks for a restart when the record of a call that %s cannot be written',
    async (_name, tool) => {
      const { gate, breakLog } = setup(() => ok());
      breakLog();

      const result = await gate.call(tool, call);

      expect(errorOf(result)).toEqual({
        code: 'internal-error',
        message: expect.stringMatching(
          /could not record this call.*restart the server/i,
        ) as unknown,
      });
      expect(JSON.stringify(result)).not.toContain(secret);
    },
  );

  it('refuses a result that does not match its schema, and shows none of it', async () => {
    const { gate, record } = setup(() => ({
      formatVersion: 1,
      untrusted: { text: 5 },
      leaked: secret,
    }));

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)).toMatchObject({
      code: 'invalid-result',
      message: expect.stringContaining('does not match its format') as unknown,
    });
    expect(record()).toMatchObject({ errorCode: 'invalid-result' });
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
    expect(errorOf(refused)).toMatchObject({
      code: 'result-too-large',
      message: expect.stringContaining('Ask for less') as unknown,
    });
    expect(over.record()).toMatchObject({ errorCode: 'result-too-large' });
  });
});

describe('createGate: the cost of a call (GR-007)', () => {
  const limit = {
    code: 'made-up-limit',
    message: 'A made-up limit. Ask less.',
  };

  it.each([
    ['ends with its own error', new ToolError(limit), limit],
    ['throws something unexpected', new Error(`boom ${secret}`), undefined],
  ])('keeps what a tool paid before it %s', async (_, thrown, failure) => {
    const { gate, record } = setup((_input, { addCost }) => {
      addCost(0.25);
      addCost(0.5);
      throw thrown;
    });

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)).toEqual(
      failure ?? expect.objectContaining({ code: 'internal-error' }),
    );
    expect(record()).toMatchObject({
      costUsd: 0.75,
      errorCode: failure?.code ?? 'internal-error',
    });
  });

  it('sends only the code, the message and the retry time of its own error', async () => {
    const known = { ...limit, retryAfterSeconds: 30 };
    const withNote = { ...known, note: `see ${secret}` };
    const { gate } = setup(() => {
      throw new ToolError(withNote);
    });

    const result = await gate.call('made_up_tool', call);

    expect(errorOf(result)).toEqual(known);
    expect(result.content[0].text).not.toContain(secret);
  });

  it('records what a tool that costs money paid, when it ends well', async () => {
    const { gate, record } = setup(
      (_input, { addCost }) => {
        addCost(0.25);
        return ok();
      },
      undefined,
      true,
    );

    await gate.call('made_up_tool', call);

    expect(record()).toMatchObject({ outcome: 'ok', costUsd: 0.25 });
  });

  it.each([
    ['paid nothing', call],
    ['got bad input', { ...call, jobId: -1 }],
    ['was refused its repository', { ...call, repository: 'evil/other' }],
  ])('records 0 for a tool that costs money and %s', async (_, args) => {
    const { gate, record } = setup(() => ok(), undefined, true);
    await gate.call('made_up_tool', args);
    expect(record()).toMatchObject({ costUsd: 0 });
  });

  it('records no cost for a tool that costs nothing', async () => {
    const { gate, record } = setup(() => ok());
    await gate.call('made_up_tool', call);
    expect(record()).not.toHaveProperty('costUsd');
  });
});
