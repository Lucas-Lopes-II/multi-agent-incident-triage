import { describe, expect, it } from 'vitest';
import { selectContext } from '../../src/context/select.ts';
import {
  createAnthropicModel,
  MAX_TOKENS,
  MODEL,
} from '../../src/model/anthropic.ts';
import { ModelCallError } from '../../src/model/client.ts';
import { createFakeModel } from '../../src/model/fake.ts';
import { callCostUsd } from '../../src/model/pricing.ts';
import { buildRequest, loadPrompt } from '../../src/model/request.ts';
import { seededRandom } from '../../tests/support/generated-runs.ts';
import type { ModelTurnRequest, ToolUseModel } from './loop.ts';
import {
  createSpendingMeter,
  EXPLAINER_MAX_COST_USD,
  EXPLAINER_MAX_INPUT_TOKENS,
  SpendingLimitError,
} from './meter.ts';
import {
  createToolUseModel,
  MAX_ANSWER_TOKENS,
  TOOL_USE_SYSTEM_TOKENS,
} from './model.ts';

const usage = (costUsd: number) => ({
  inputTokens: 1,
  outputTokens: 1,
  costUsd,
});
const request = { system: '', tools: [], messages: [], callsLeft: 5 };
const micro = (usd: number) => Math.round(usd * 1_000_000);

/** A canned answer of the API that ends with `stop_reason`, and reports its usage. */
const billed = (stop_reason: string, output_tokens: number) =>
  Promise.resolve(
    Response.json({
      content: [{ type: 'text', text: '{}' }],
      stop_reason,
      usage: { input_tokens: 3_000, output_tokens },
    }),
  );
/** An HTTP 500, which reports no usage. */
const serverError = () =>
  Promise.resolve(Response.json({ type: 'error' }, { status: 500 }));

/** A metered model under test whose most is `mostUsd`, and whose calls end as `replies` say. */
function metered(mostUsd: number, replies: (number | Error)[]) {
  const meter = createSpendingMeter();
  let calls = 0;
  const model: ToolUseModel = {
    model: 'test',
    maxCostUsd: () => mostUsd,
    next() {
      calls += 1;
      const reply = replies.shift() ?? 0;
      return reply instanceof Error
        ? Promise.reject(reply)
        : Promise.resolve({ text: '', toolCalls: [], usage: usage(reply) });
    },
  };
  return { meter, model: meter.toolUseModel(model), calls: () => calls };
}

describe('the spending meter (NFR-005)', () => {
  it.each([
    ['an answer', 0.003, 0.003],
    [
      'a refusal, with its usage',
      new ModelCallError('refusal', 'No.', {
        retryable: false,
        usage: usage(0.001),
      }),
      0.001,
    ],
    [
      'a timeout, which reports none, as its most',
      new ModelCallError('timeout', 'Slow.', { retryable: true }),
      0.2,
    ],
    ['any other error as its most', new Error('A bug.'), 0.2],
  ])('counts %s', async (_name, reply, spentUsd) => {
    const { meter, model } = metered(0.2, [reply]);

    await model.next(request).catch(() => undefined);

    expect(meter.spentUsd).toBe(spentUsd);
  });

  // The usage comes from the API's answer, which the meter doesn't trust: it fails closed.
  it.each([
    ['no tokens', {}],
    ['a negative count', { input_tokens: -1_000_000, output_tokens: 10 }],
  ])(
    'counts an answer that reports %s as its most',
    async (_name, reported) => {
      const meter = createSpendingMeter();
      const answer = { content: [], stop_reason: 'end_turn', usage: reported };
      const model = createToolUseModel({
        apiKey: 'test-key',
        fetch: () => Promise.resolve(Response.json(answer)),
      });

      await meter.toolUseModel(model).next(request);

      expect(meter.spentUsd).toBe(model.maxCostUsd(request));
    },
  );

  it.each([Number.NaN, Infinity])(
    'counts a refusal that costs %s as its most',
    async (costUsd) => {
      const refused = new ModelCallError('refusal', 'No.', {
        retryable: false,
        usage: usage(costUsd),
      });
      const { meter, model } = metered(0.2, [refused]);

      await expect(model.next(request)).rejects.toBe(refused);

      expect(meter.spentUsd).toBe(0.2);
    },
  );

  it('refuses a call whose most is not a number', async () => {
    const { meter, model, calls } = metered(Number.NaN, [0.001]);

    await expect(model.next(request)).rejects.toBeInstanceOf(
      SpendingLimitError,
    );

    expect(calls()).toBe(0);
    expect(meter).toMatchObject({ spentUsd: 0, stopped: true });
  });

  it('stops before a call that would bring the total to US$0.50, and stays stopped', async () => {
    const { meter, model, calls } = metered(0.25, [0.25]);

    await model.next(request);
    await expect(model.next(request)).rejects.toBeInstanceOf(
      SpendingLimitError,
    );

    expect(calls()).toBe(1);
    expect(meter).toMatchObject({ spentUsd: 0.25, stopped: true });
    const explainer = createFakeModel([{ answer: {} }]);
    const explain = meter
      .explainer(explainer)
      .explain({ system: '', user: '' });
    await expect(explain).rejects.toBeInstanceOf(SpendingLimitError);
    expect(explainer.requests).toHaveLength(0);
  });

  it('lets a call through that keeps the total just under US$0.50', async () => {
    const { model, calls } = metered(0.249_999, [0.25]);

    await model.next(request);
    await model.next(request);

    expect(calls()).toBe(2);
  });

  it('counts a call that is still running, so that calls at the same time stay under US$0.50', async () => {
    const { meter, model, calls } = metered(0.02, [0.47]);
    await model.next(request);
    let finish: () => void = () => undefined;
    const explainer = meter.explainer({
      model: 'slow',
      explain: () =>
        new Promise((resolve) => {
          finish = () => {
            resolve({ answer: {}, usage: usage(0.01) });
          };
        }),
    });

    // US$0.47 spent, US$0.018 for the running explanation, and US$0.02 more would pass the limit.
    const running = explainer.explain({ system: '', user: '' });
    await expect(model.next(request)).rejects.toBeInstanceOf(
      SpendingLimitError,
    );
    finish();
    await running;

    expect(calls()).toBe(1);
    expect(meter.spentUsd).toBe(0.48);
  });

  it("counts an explanation's call as US$0.018, which covers spec 001's largest request", async () => {
    const bodies: string[] = [];
    const explainer = createAnthropicModel({
      apiKey: 'test-key',
      fetch: (_input, init) => {
        bodies.push(typeof init?.body === 'string' ? init.body : '');
        return Promise.reject(new TypeError('fetch failed'));
      },
    });
    // Two bytes a character fill the byte budget before the character one.
    const log = Array.from({ length: 2_000 }, () => 'é'.repeat(60)).join('\n');
    const explained = explainer.explain(
      buildRequest(await loadPrompt(), selectContext(log)),
    );
    await expect(explained).rejects.toBeInstanceOf(ModelCallError);

    const bytes = Buffer.byteLength(bodies[0] ?? '');
    expect(bytes).toBeGreaterThan(85_000);
    expect(bytes).toBeLessThan(EXPLAINER_MAX_INPUT_TOKENS);
    expect(EXPLAINER_MAX_COST_USD).toBe(0.018);
  });

  it('NFR-005: over generated runs of both models, lets no call bring the total to US$0.50', async () => {
    const random = seededRandom(20261225);
    // Characters of two and four bytes, and characters that JSON escapes into more.
    const pieces = ['a', 'é', '😀', '"', '\\', '\n', '\u0001'];
    const text = () =>
      Array.from({ length: random(3_000) }, () => pieces[random(7)]).join('');
    for (let generated = 0; generated < 10; generated++) {
      const meter = createSpendingMeter();
      let [sent, expected, before, most, maxOutput] = [0, 0, 0, 0, 0];
      const fetch: typeof globalThis.fetch = (_input, init) => {
        sent += 1;
        expect(micro(before) + micro(most)).toBeLessThan(micro(0.5));
        if (maxOutput === MAX_ANSWER_TOKENS) {
          const bytes = Buffer.byteLength(init?.body as string);
          const inputTokens = bytes + TOOL_USE_SYSTEM_TOKENS;
          const outputTokens = maxOutput;
          expect(callCostUsd(MODEL, { inputTokens, outputTokens })).toBe(most);
        }
        // An answer, a refusal, a cut answer that used all its output, or no usage.
        const ending = random(4);
        const outputTokens = [random(maxOutput), random(100), maxOutput][
          ending
        ];
        const stop = ['end_turn', 'refusal', 'max_tokens'][ending];
        if (stop === undefined || outputTokens === undefined) {
          expected += micro(most);
          return serverError();
        }
        expected += micro(
          callCostUsd(MODEL, { inputTokens: 3_000, outputTokens }),
        );
        return billed(stop, outputTokens);
      };
      const toolUse = createToolUseModel({ apiKey: 'test-key', fetch });
      const metered = meter.toolUseModel(toolUse);
      const explainer = meter.explainer(
        createAnthropicModel({ apiKey: 'test-key', fetch }),
      );
      const callOne = (kind: number) => {
        before = meter.spentUsd;
        const system = text();
        if (kind === 0) {
          const messages = [{ role: 'user' as const, text: text() }];
          const turn = { ...request, system, messages };
          [most, maxOutput] = [toolUse.maxCostUsd(turn), MAX_ANSWER_TOKENS];
          return metered.next(turn).catch((error: unknown) => error);
        }
        [most, maxOutput] = [EXPLAINER_MAX_COST_USD, MAX_TOKENS];
        const asked = explainer.explain({ system, user: text() });
        return asked.catch((error: unknown) => error);
      };
      // Each call costs at least US$0.0003, so a meter that works stops within 1,667 calls.
      for (let calls = 0; !meter.stopped; calls++) {
        if (calls === 2_000) expect.fail('The meter let 2,000 calls through.');
        await callOne(random(2));
      }
      // Once stopped, no call of either model goes out.
      const sentAtStop = sent;
      for (const kind of [0, 1, 0, 1]) {
        await expect(callOne(kind)).resolves.toBeInstanceOf(SpendingLimitError);
      }
      expect(sent).toBe(sentAtStop);
      expect(meter.spentUsd).toBe(expected / 1_000_000);
      expect(meter.spentUsd).toBeLessThan(0.5);
    }
  });

  it('NFR-005: an explanation whose call reports no usage keeps its US$0.018', async () => {
    let sent = 0;
    // An HTTP 500, a dropped connection, and a call that only the time limit ends.
    const failures = [
      serverError,
      () => Promise.reject(new TypeError('fetch failed')),
      (signal?: AbortSignal | null) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new Error('Aborted.'));
          });
        }),
    ];
    const fetch: typeof globalThis.fetch = (_input, init) =>
      failures[(sent += 1) % 3]?.(init?.signal) ?? serverError();
    const meter = createSpendingMeter();
    const explainer = meter.explainer(
      createAnthropicModel({ apiKey: 'test-key', timeoutMs: 5, fetch }),
    );
    const explain = () => explainer.explain({ system: '', user: '' });
    const problems = new Set<string>();
    for (let call = 1; call <= 27; call++) {
      const error = await explain().catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ModelCallError);
      expect(error).toMatchObject({ usage: undefined });
      problems.add((error as ModelCallError).problem);
    }

    expect([...problems].sort()).toEqual(['api-error', 'timeout']);
    expect(meter.spentUsd).toBe(0.486);
    await expect(explain()).rejects.toBeInstanceOf(SpendingLimitError);
    expect(sent).toBe(27);
  });

  it('NFR-005: refuses a long turn at US$0.45 spent, which the standard rate would let through', async () => {
    const meter = createSpendingMeter();
    const spent = createFakeModel([{ answer: {}, usage: usage(0.45) }]);
    await meter.explainer(spent).explain({ system: '', user: '' });
    let sent = 0;
    const model = createToolUseModel({
      apiKey: 'test-key',
      fetch: () => billed('end_turn', (sent += 1)),
    });
    // T23a's long prompt: under 100,000 characters, over 100,000 bytes.
    const long: ModelTurnRequest = {
      ...request,
      messages: [{ role: 'user', text: 'é'.repeat(60_000) }],
    };

    // Past the line, both rates of Claude Haiku 5.5 are five times the standard ones.
    expect(0.45 + model.maxCostUsd(long) / 5).toBeLessThan(0.5);
    await expect(meter.toolUseModel(model).next(long)).rejects.toBeInstanceOf(
      SpendingLimitError,
    );
    expect(sent).toBe(0);
    expect(meter.spentUsd).toBe(0.45);
  });
});
