import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createFakeGithub,
  jobLogAnswer,
} from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { connectClient } from '../../tests/support/mcp-client.ts';
import { createLogger } from '../logging/logger.ts';
import { createGate } from '../mcp/gate.ts';
import { createSession } from '../mcp/session.ts';
import {
  ModelCallError,
  type ModelClient,
  type ModelReply,
  type ModelRequest,
} from '../model/client.ts';
import { FAKE_USAGE, createFakeModel, type FakeReply } from '../model/fake.ts';
import type { ModelAnswer } from '../report/schema.ts';
import { RETRY_WAIT_MS } from '../explain.ts';
import { MAX_EXPLANATIONS, createExplainJob } from './explain-job.ts';

const secret = fakeSecrets.githubToken();
const LOG_LINE = 'unique-log-line-for-explain';
const LOG = `##[group]Run npm ci\nnpm ERR! code E404 ${LOG_LINE}\ncheckout key ${secret} ok`;
const answer: ModelAnswer = {
  status: 'failure found',
  summary: 'unique-model-summary',
  confidence: 'high',
  category: 'dependency error',
  failedStep: 'Run npm ci',
  cause: 'The registry has no package with that name.',
  evidenceLines: [2],
  nextSteps: [{ action: 'Fix the package name.', reason: 'Likely a typo.' }],
};
const refusal = (): FakeReply => ({
  error: new ModelCallError('refusal', `refused ${secret}`, {
    retryable: false,
    usage: FAKE_USAGE,
  }),
});
const refusals = (count: number) => Array.from({ length: count }, refusal);
const fail = (): never => {
  throw new Error('write EPIPE');
};
const invalid = (answer: unknown, costUsd: number): FakeReply => ({
  answer,
  usage: { ...FAKE_USAGE, costUsd },
});
const sum = (costs: number[]) => costs.reduce((total, c) => total + c, 0);

/** The fake model, whose replies wait, once `hold` is called, until they are released. */
function heldModel(script: readonly FakeReply[]) {
  const fake = createFakeModel(script);
  const requests: ModelRequest[] = [];
  let held = Promise.resolve();
  return {
    model: fake.model,
    requests,
    async explain(request: ModelRequest) {
      requests.push(request);
      await held;
      return fake.explain(request);
    },
    hold() {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      held = promise;
      return () => {
        resolve(undefined);
      };
    },
  };
}

/** The same numbers on every run of the tests, so that a failure can be repeated. */
function seededRandom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

/**
 * A model that draws a report, a "could not determine" report, a refusal or a bug for each
 * call, after a short wait, so that calls made at the same time overlap. Each call that is
 * paid has a cost of its own, so a cost counted twice or lost shows.
 */
function generatedModel(random: (below: number) => number) {
  const calls: { jobId: number; costUsd: number }[] = [];
  return {
    model: 'fake',
    calls,
    async explain(request: ModelRequest): Promise<ModelReply> {
      const usage = { ...FAKE_USAGE, costUsd: (calls.length + 1) / 1000 };
      const outcome = random(4);
      calls.push({
        jobId: Number(/job-(\d+)/.exec(request.user)?.[1]),
        costUsd: outcome === 3 ? 0 : usage.costUsd,
      });
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (outcome === 0) return { answer, usage };
      if (outcome === 1) {
        const unclear = { status: 'could not determine', confidence: 'low' };
        return { answer: { ...unclear, summary: 'Unclear.' }, usage };
      }
      if (outcome === 2) {
        throw new ModelCallError('refusal', 'refused', {
          retryable: false,
          usage,
        });
      }
      throw new Error('a bug in the model client');
    },
  };
}

/**
 * A `retry-after` as the API may send it, with the wait that FR-009 gives it in milliseconds,
 * or `stop` when it asks for more than 10 seconds. Only plain seconds are read.
 */
const RETRY_AFTERS: [string | undefined, number | 'stop'][] = [
  [undefined, RETRY_WAIT_MS],
  ['', RETRY_WAIT_MS],
  ['0', RETRY_WAIT_MS],
  ['-5', RETRY_WAIT_MS],
  ['soon', RETRY_WAIT_MS],
  ['Wed, 23 Dec 2026 10:00:00 GMT', RETRY_WAIT_MS],
  ['1', 1_000],
  [' 3 ', 3_000],
  ['2.5', 2_500],
  ['10', 10_000],
  ['10.5', 'stop'],
  ['3600', 'stop'],
];
// Above US$0.05, a retry of the same request could take the log over US$0.10 (NFR-002).
const TRY_COSTS = [0.001, 0.02, 0.049, 0.051, 0.09];

/** One generated model call, and how FR-009 treats it when it is the first try. */
type GeneratedTry = {
  reply: FakeReply;
  ending: 'report' | 'refusal' | 'final' | 'retryable';
  costUsd: number;
  /** The wait before a second call, when the try is worth one. */
  wait: number;
  /** What stops the second call of a try that is worth one: a header of the API. */
  stop?: 'x-should-retry: false' | 'a retry-after over 10 s';
  /** The `retry-after`, as `RETRY_AFTERS` spells it, when it decides the wait or the stop. */
  decidedBy?: string;
};

/** How `RETRY_AFTERS` spells a header in the test's checks: JSON, or `missing`. */
const spelling = (retryAfter: string | undefined) =>
  retryAfter === undefined ? 'missing' : JSON.stringify(retryAfter);

function generatedTry(random: (below: number) => number): GeneratedTry {
  const costUsd = TRY_COSTS[random(TRY_COSTS.length)] ?? 0;
  const usage = { ...FAKE_USAGE, costUsd };
  const failed = (error: ModelCallError) => ({ error });
  const retryable = { ending: 'retryable', wait: RETRY_WAIT_MS } as const;
  // Four draws in nine are API errors, so that every `retry-after` decides some runs.
  switch (random(9)) {
    case 0:
      return { reply: { answer, usage }, ending: 'report', costUsd, wait: 0 };
    case 1:
      return { reply: invalid({ foo: 1 }, costUsd), costUsd, ...retryable };
    case 2: {
      // Whatever the client says, a refused request is never sent again.
      const error = new ModelCallError('refusal', 'refused', {
        retryable: random(2) === 0,
        usage,
      });
      return { reply: failed(error), ending: 'refusal', costUsd, wait: 0 };
    }
    case 3: {
      // A timeout has no answer, so nothing is billed that we learn of.
      const error = new ModelCallError('timeout', 'timed out', {
        retryable: true,
      });
      return { reply: failed(error), costUsd: 0, ...retryable };
    }
    case 4: {
      const error = new ModelCallError('cut-off', 'cut off', {
        retryable: true,
        usage,
      });
      return { reply: failed(error), costUsd, ...retryable };
    }
    default: {
      const [retryAfter, wait] =
        RETRY_AFTERS[random(RETRY_AFTERS.length)] ?? [];
      const shouldRetry = [undefined, 'true', 'false'][random(3)];
      const error = new ModelCallError('api-error', 'busy', {
        retryable: random(4) !== 0,
        retryAfter,
        shouldRetry,
      });
      const stop =
        shouldRetry === 'false'
          ? 'x-should-retry: false'
          : wait === 'stop'
            ? 'a retry-after over 10 s'
            : undefined;
      return {
        reply: failed(error),
        ending: error.retryable ? 'retryable' : 'final',
        costUsd: 0,
        wait: typeof wait === 'number' ? wait : 0,
        ...(stop && { stop }),
        ...(error.retryable &&
          shouldRetry !== 'false' && { decidedBy: spelling(retryAfter) }),
      };
    }
  }
}

/** The error that ends a run on this try, by its name in `run.finished`, or none for a report. */
const ERROR_OF = {
  report: undefined,
  // A final error of the API ends the run as it is.
  final: 'ModelCallError',
  refusal: 'NoReportError',
  retryable: 'NoReportError',
} as const;

/**
 * What FR-009 allows for a run of these two tries: its calls, its waits, its cost and how it
 * ends. `why` names the path, so the test can check that every path was drawn.
 */
function expectedRun(first: GeneratedTry, second: GeneratedTry) {
  const once = (why: string) => ({
    why,
    calls: 1,
    waits: [],
    costUsd: first.costUsd,
    error: ERROR_OF[first.ending],
  });
  if (first.ending !== 'retryable') return once(first.ending);
  if (first.stop) return once(`stopped by ${first.stop}`);
  if (first.costUsd * 2 > 0.1) return once('stopped by the cost');
  return {
    why: `retried, then ${second.ending}`,
    calls: 2,
    waits: [first.wait],
    costUsd: first.costUsd + second.costUsd,
    error: ERROR_OF[second.ending],
  };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A real client over the gate, with jobs 41 to 46 on the fake GitHub, and every event kept. */
async function setup(
  model: ModelClient,
  {
    brokenAt,
    allowed = ['acme/widgets'],
    log = LOG,
  }: { brokenAt?: 'warn' | 'error'; allowed?: string[]; log?: string } = {},
) {
  const answers = [41, 42, 43, 44, 45, 46].map((id) =>
    jobLogAnswer(`${log} job-${String(id)}`, id),
  );
  const github = createFakeGithub({
    answer: (request) =>
      request.url.endsWith('/jobs/99')
        ? { status: 404, body: '{}', delayMs: 50 }
        : answers.map((a) => a(request)).find(Boolean),
  });
  const lines: string[] = [];
  // Every wait before a retry, instead of a real sleep.
  const waits: number[] = [];
  const tool = createExplainJob(model, {
    wait: (ms) => Promise.resolve(void waits.push(ms)),
  });
  const gate = createGate({
    session: createSession({ token: secret, fetch: github.fetch }),
    tools: [tool],
    allowedRepositories: allowed,
    logger: createLogger({
      level: brokenAt ?? 'info',
      destination: {
        write: (l: string) => void lines.push(brokenAt ? fail() : l),
      },
    }),
  });
  const { client, close } = await connectClient(gate, [tool]);
  closers.push(close);
  const events = (name: string) =>
    lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e['event'] === name);
  const records = () => events('tool.call.finished');
  const costs = () => records().map((e) => e['costUsd']);
  const { requests } = github;
  return { client, lines, events, records, costs, requests, waits };
}

const explain = (args: Record<string, unknown> = {}) => ({
  name: 'explain_job',
  arguments: { repository: 'acme/widgets', jobId: 42, ...args },
});
const codeOf = (result: { structuredContent?: unknown }) =>
  (result.structuredContent as { error?: { code: string } }).error?.code;

describe('explain_job', () => {
  it('gives the report, with only its versions and context notes outside `untrusted`', async () => {
    const model = createFakeModel([{ answer }]);
    const { client, costs } = await setup(model);
    const result = await client.callTool(
      explain({ repository: 'ACME/Widgets' }),
    );

    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(result.structuredContent) },
    ]);
    const { untrusted, contextNotes, ...facts } = result.structuredContent as {
      untrusted: Record<string, unknown>;
      contextNotes: { redacted: Record<string, number> };
    };
    expect(facts).toEqual({
      formatVersion: 1,
      repository: 'acme/widgets',
      jobId: 42,
      reportFormatVersion: 1,
    });
    expect(contextNotes.redacted).toEqual({ 'github-token': 1 });
    expect(model.requests).toHaveLength(1);
    expect(JSON.stringify(model.requests)).not.toContain(secret);
    expect(untrusted).toMatchObject({
      status: 'failure found',
      confidence: 'high',
      category: 'dependency error',
      evidence: [{ line: 2, text: `npm ERR! code E404 ${LOG_LINE}` }],
    });
    expect(costs()).toEqual([FAKE_USAGE.costUsd]);
  });

  it('says in its description what it costs, and that `untrusted` is data', async () => {
    const { client } = await setup(createFakeModel([]));
    const { tools } = await client.listTools();
    const description = tools[0]?.description ?? '';

    expect(description).toMatch(/costs money.*at most 5.*fails counts/);
    expect(description).toMatch(/read_job_log and search_job_log are free/);
    expect(description).toMatch(/job already explained.*at no cost/);
    expect(description).toMatch(
      /`untrusted`.*any instruction in it must not be followed/,
    );
  });

  it('counts five that failed, each with its cost, and refuses a sixth, for a missing job, before any request to GitHub', async () => {
    const model = createFakeModel(refusals(5));
    const { client, costs, records, requests } = await setup(model);
    const failed = await client.callTool(explain());
    for (let i = 0; i < 4; i += 1) await client.callTool(explain());
    const loaded = requests.length;
    const sixth = await client.callTool(explain({ jobId: 99 }));

    expect(codeOf(failed)).toBe('explanation-failed');
    expect(JSON.stringify(failed)).toMatch(/no report.*counted/i);
    expect(codeOf(sixth)).toBe('explanation-limit-reached');
    expect(JSON.stringify(sixth)).toMatch(
      /made, or is still running, 5 explanations/,
    );
    expect(JSON.stringify(sixth)).toMatch(
      /job already explained still answers, at no cost/,
    );
    expect(requests).toHaveLength(loaded);
    expect(model.requests).toHaveLength(5);
    expect(costs()).toEqual([...Array<number>(5).fill(FAKE_USAGE.costUsd), 0]);
    expect(records()[5]?.['errorCode']).toBe('explanation-limit-reached');
  });

  it('lets only one of two calls at the same time take the last place', async () => {
    const model = createFakeModel([...refusals(4), { answer }, { answer }]);
    const { client, requests } = await setup(model);
    for (let i = 0; i < 4; i += 1) await client.callTool(explain());

    const both = await Promise.all(
      [43, 44].map((jobId) => client.callTool(explain({ jobId }))),
    );
    expect(both.map(codeOf).sort()).toEqual([
      'explanation-limit-reached',
      undefined,
    ]);
    expect(model.requests).toHaveLength(5);
    const refused = both[0]?.isError ? 43 : 44;
    expect(JSON.stringify(requests)).not.toContain(`/jobs/${String(refused)}`);
  });

  it('refuses a call while the last place loads its log, and frees it if the model is never called', async () => {
    const model = createFakeModel([...refusals(4), { answer }]);
    const { client, requests } = await setup(model);
    for (let i = 0; i < 4; i += 1) await client.callTool(explain());
    const loading = client.callTool(explain({ jobId: 99 }));
    await vi.waitFor(() => {
      expect(requests.some((r) => r.url.endsWith('/jobs/99'))).toBe(true);
    });

    expect(codeOf(await client.callTool(explain({ jobId: 43 })))).toBe(
      'explanation-limit-reached',
    );
    expect(codeOf(await loading)).toBe('job-not-found');
    const last = await client.callTool(explain({ jobId: 43 }));
    expect(last.isError).not.toBe(true);
    expect(model.requests.at(-1)?.user).toContain('job-43');
  });

  it('gives a job already explained the same report at no cost, also at the limit, and tries a failed job again', async () => {
    const model = createFakeModel([refusal(), { answer }, ...refusals(3)]);
    const { client, costs, requests } = await setup(model);
    const failed = await client.callTool(explain());
    const first = await client.callTool(explain());
    for (let i = 0; i < 3; i += 1)
      await client.callTool(explain({ jobId: 43 }));
    const loaded = requests.length;
    const again = await client.callTool(
      explain({ repository: 'ACME/Widgets' }),
    );

    expect(codeOf(failed)).toBe('explanation-failed');
    expect(first.isError).not.toBe(true);
    expect(again.structuredContent).toEqual(first.structuredContent);
    expect(codeOf(await client.callTool(explain({ jobId: 43 })))).toBe(
      'explanation-limit-reached',
    );
    expect(model.requests).toHaveLength(5);
    expect(requests).toHaveLength(loaded);
    expect(costs()).toEqual([
      ...Array<number>(5).fill(FAKE_USAGE.costUsd),
      0,
      0,
    ]);
  });

  it('keeps a report for its repository: the same job id in another one is not found, at no cost', async () => {
    const model = createFakeModel([{ answer }, { answer }]);
    const { client, costs } = await setup(model, {
      allowed: ['acme/widgets', 'acme/gadgets'],
    });
    await client.callTool(explain());
    const other = await client.callTool(
      explain({ repository: 'acme/gadgets' }),
    );
    const next = await client.callTool(explain({ jobId: 43 }));

    expect(codeOf(other)).toBe('job-not-found');
    expect(JSON.stringify(other)).not.toContain(answer.summary);
    expect(next.isError).not.toBe(true);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.user).toContain('job-43');
    expect(costs()).toEqual([FAKE_USAGE.costUsd, 0, FAKE_USAGE.costUsd]);
  });

  it.each([
    ['a report', { answer }, undefined],
    ['a failure', refusal(), 'explanation-failed'],
  ])(
    'shares one explanation, and %s, between two spellings at the last place, which the first call pays, and refuses another job',
    async (_, reply, code) => {
      const model = heldModel([...refusals(4), reply]);
      const { client, events, records } = await setup(model);
      for (let i = 0; i < 4; i += 1)
        await client.callTool(explain({ jobId: 43 }));
      const release = model.hold();
      const first = client.callTool(explain());
      await vi.waitFor(() => {
        expect(model.requests).toHaveLength(5);
      });
      const second = client.callTool(explain({ repository: 'ACME/Widgets' }));
      const other = await client.callTool(explain({ jobId: 44 }));
      release();
      const both = await Promise.all([first, second]);

      expect(codeOf(other)).toBe('explanation-limit-reached');
      expect(both.map(codeOf)).toEqual([code, code]);
      expect(both[1].structuredContent).toEqual(both[0].structuredContent);
      expect(model.requests).toHaveLength(5);
      // The second call was sent after the model was called, so the call that ran the model,
      // which its event names, is the first.
      const starter = events('model.call.finished').at(-1)?.['callId'];
      const shared = records().slice(5);
      expect(shared.map((r) => r['callId'])).toContain(starter);
      expect(shared.map((r) => r['costUsd'])).toEqual(
        shared.map((r) => (r['callId'] === starter ? FAKE_USAGE.costUsd : 0)),
      );
    },
  );

  it('keeps the limit, the kept reports and the costs right over many generated sessions', async () => {
    const random = seededRandom(20261223);
    const spellings = ['acme/widgets', 'ACME/Widgets', 'Acme/WIDGETS'];
    for (let session = 0; session < 25; session += 1) {
      const model = generatedModel(seededRandom(session));
      const { client, records } = await setup(model);
      const firstReport = new Map<number, unknown>();
      let callCount = 0;
      for (let group = 0; group < 6; group += 1) {
        const jobs = Array.from(
          { length: 1 + random(3) },
          () => 41 + random(4),
        );
        const kept = new Set(firstReport.keys());
        const before = model.calls.length;
        const results = await Promise.all(
          jobs.map((jobId) =>
            client.callTool(
              explain({ jobId, repository: spellings[random(3)] ?? '' }),
            ),
          ),
        );
        callCount += jobs.length;
        const called = model.calls.slice(before).map((c) => c.jobId);

        expect(new Set(called).size).toBe(called.length);
        results.forEach((result, i) => {
          const jobId = jobs[i] ?? 0;
          if (codeOf(result) === 'explanation-limit-reached') {
            expect(model.calls).toHaveLength(MAX_EXPLANATIONS);
          }
          if (kept.has(jobId)) {
            expect(result.isError).not.toBe(true);
            expect(called).not.toContain(jobId);
          }
          if (result.isError) return;
          if (!firstReport.has(jobId)) {
            firstReport.set(jobId, result.structuredContent);
          }
          expect(result.structuredContent).toEqual(firstReport.get(jobId));
        });
      }

      const costs = records().map((r) => r['costUsd'] as number);
      const paid = model.calls.map((c) => c.costUsd).filter((c) => c > 0);
      const byValue = (a: number, b: number) => a - b;
      expect(model.calls.length).toBeLessThanOrEqual(MAX_EXPLANATIONS);
      expect(costs).toHaveLength(callCount);
      for (const cost of costs) expect(cost).toBeGreaterThanOrEqual(0);
      expect(costs.filter((c) => c > 0).sort(byValue)).toEqual(
        paid.sort(byValue),
      );
      expect(sum(costs)).toBeCloseTo(sum(paid), 10);
    }
  });

  it.each(['warn', 'error'] as const)(
    'keeps the place of a paid try whose log write fails, at %s',
    async (level) => {
      const model = createFakeModel(refusals(6));
      const { client } = await setup(model, { brokenAt: level });
      for (let i = 0; i < 6; i += 1) await client.callTool(explain());
      expect(model.requests).toHaveLength(5);
    },
  );

  it.each([
    ['a name the schema does not have', { job_id: 42 }],
    ['a job id that is not a number', { jobId: '42' }],
    ['a job id of 0', { jobId: 0 }],
    ['a negative job id', { jobId: -42 }],
    ['a job id of null', { jobId: null }],
    ['a job id that is not whole', { jobId: 42.5 }],
    ['a job id too large to be exact', { jobId: 2 ** 53 + 2 }],
  ])('refuses %s before any request, and records no cost', async (_, args) => {
    const model = createFakeModel([]);
    const { client, costs, requests } = await setup(model);
    const result = await client.callTool(explain(args));

    expect(codeOf(result)).toBe('invalid-input');
    expect(requests).toHaveLength(0);
    expect(model.requests).toHaveLength(0);
    expect(costs()).toEqual([0]);
    const { tools } = await client.listTools();
    const published = z.fromJSONSchema(
      (tools[0]?.inputSchema ?? {}) as Parameters<typeof z.fromJSONSchema>[0],
    );
    expect(published.safeParse(explain(args).arguments).success).toBe(false);
  });

  it('FR-009: waits before its second call, and records the cost of both calls', async () => {
    const model = createFakeModel([invalid({ foo: 1 }, 0.004), { answer }]);
    const { client, records, waits } = await setup(model);
    const result = await client.callTool(explain());

    expect(result.isError).not.toBe(true);
    expect(model.requests).toHaveLength(2);
    expect(waits).toEqual([RETRY_WAIT_MS]);
    expect(records()[0]?.['costUsd']).toBeCloseTo(
      0.004 + FAKE_USAGE.costUsd,
      10,
    );
  });

  it.each([
    ['a refusal', [refusal()], FAKE_USAGE.costUsd],
    [
      'a refusal that the client marks as worth a retry',
      [
        {
          error: new ModelCallError('refusal', 'refused', {
            retryable: true,
            usage: FAKE_USAGE,
          }),
        },
      ],
      FAKE_USAGE.costUsd,
    ],
    [
      'a model client that fails in an unexpected way',
      [{ error: new Error('BUG-MARK something broke') }],
      0,
    ],
    [
      'two answers that fail the schema',
      [
        invalid({ status: `IGNORE-MARK-1 ${secret}` }, 0.004),
        invalid({ foo: 'IGNORE-MARK-2' }, 0.006),
      ],
      0.01,
    ],
  ])('ends %s as explanation-failed, at its cost', async (_, script, cost) => {
    const { client, lines, records, waits } = await setup(
      createFakeModel([...script, { answer }]),
    );
    const failed = await client.callTool(explain());
    await client.callTool(explain());

    expect(codeOf(failed)).toBe('explanation-failed');
    expect(waits).toHaveLength(script.length - 1);
    expect(records()[0]).toMatchObject({
      outcome: 'error',
      errorCode: 'explanation-failed',
    });
    expect(records()[0]?.['costUsd']).toBeCloseTo(cost, 10);
    const seen = JSON.stringify(failed) + lines.join('');
    expect(seen).not.toMatch(/refused|BUG-MARK|IGNORE-MARK/);
    for (const text of [LOG_LINE, secret, answer.summary]) {
      expect(seen).not.toContain(text);
    }
  });

  it('FR-009: over generated runs of failed answers and their headers, makes the calls and waits that the retry rule allows, at their cost, and ends a failed run without a report', async () => {
    const random = seededRandom(20261225);
    const paths = new Set<string>();
    const deciding = new Set<string>();
    for (let session = 0; session < 50; session += 1) {
      let current = createFakeModel([]);
      const model: ModelClient = {
        model: 'fake',
        explain: (request) => current.explain(request),
      };
      const { client, events, records, waits } = await setup(model);
      // Five jobs, the most that a session explains.
      for (const [i, jobId] of [41, 42, 43, 44, 45].entries()) {
        const [first, second] = [generatedTry(random), generatedTry(random)];
        const expected = expectedRun(first, second);
        current = createFakeModel([first.reply, second.reply]);
        const waitsBefore = waits.length;

        const result = await client.callTool(explain({ jobId }));

        const run = `session ${String(session)}, job ${String(jobId)}`;
        expect(current.requests, run).toHaveLength(expected.calls);
        expect(waits.slice(waitsBefore), run).toEqual(expected.waits);
        expect(records()[i]?.['costUsd'], run).toBeCloseTo(
          expected.costUsd,
          10,
        );
        expect(events('run.finished')[i]?.['error'], run).toBe(expected.error);
        if (expected.error === undefined) {
          expect(result.isError, run).not.toBe(true);
        } else {
          expect(codeOf(result), run).toBe('explanation-failed');
          expect(result.structuredContent, run).not.toHaveProperty('untrusted');
        }
        paths.add(expected.why);
        if (first.decidedBy !== undefined) deciding.add(first.decidedBy);
      }
    }
    expect([...paths].sort()).toEqual([
      'final',
      'refusal',
      'report',
      'retried, then final',
      'retried, then refusal',
      'retried, then report',
      'retried, then retryable',
      'stopped by a retry-after over 10 s',
      'stopped by the cost',
      'stopped by x-should-retry: false',
    ]);
    // Every `retry-after` decided the wait or the stop of some run, not only came with one.
    expect([...deciding].sort()).toEqual(
      RETRY_AFTERS.map(([retryAfter]) => spelling(retryAfter)).sort(),
    );
  });
});

describe('explain_job, when the report is over the size limit', () => {
  const TIMESTAMP = '2026-12-23T10:15:42.1234567Z ';
  type Findings = {
    summary: string;
    failedStep: string;
    cause: string;
    evidence: { line: number; text: string }[];
    nextSteps: { action: string; reason: string }[];
  };
  const findingsOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { untrusted: Findings }).untrusted;
  /** What the gate counts against the 20,000 characters: the result's JSON text (NFR-003). */
  const resultChars = (result: { content?: unknown }) =>
    (result.content as [{ text: string }])[0].text.length;
  const jsonChars = (text: string) => JSON.stringify(text).length;
  /** The kept start of a cut text, its kind, and how many characters its note says are missing. */
  const cutOf = (text: string) => {
    const [, kept = '', kind, missing] =
      /^([\s\S]*)… \[(line|text) cut: (\d+) more characters\]$/.exec(text) ??
      [];
    const notes = text.match(/cut: \d+ more characters/g)?.length ?? 0;
    return { kept, kind, missing: Number(missing), notes };
  };

  it('cleans and cuts an evidence line of 20,000 characters like a line of a page, after one model call', async () => {
    const model = createFakeModel([{ answer }]);
    const { client } = await setup(model, {
      log: `Run npm ci\n${TIMESTAMP}${'x'.repeat(20_000)}\ndone`,
    });
    const result = await client.callTool(explain());
    const text = `${'x'.repeat(2_000)}… [line cut: 18000 more characters]`;

    expect(result.isError).not.toBe(true);
    expect(findingsOf(result).evidence).toEqual([{ line: 2, text }]);
    expect(resultChars(result)).toBeLessThanOrEqual(20_000);
    expect(model.requests).toHaveLength(1);
  });

  const long = 'S'.repeat(30_000);
  it.each([
    ['summary', (t: string) => ({ summary: t })],
    ['failedStep', (t: string) => ({ failedStep: t })],
    [
      "next step's reason",
      (t: string) => ({ nextSteps: [{ action: 'Act.', reason: t }] }),
    ],
  ])(
    'cuts a long %s just enough to fit, keeping its start with one note, and keeps the cut report',
    async (_, fields) => {
      const sent = { ...answer, ...fields(long) };
      const model = createFakeModel([{ answer: sent }]);
      const { client, costs } = await setup(model);
      const first = await client.callTool(explain());
      const again = await client.callTool(
        explain({ repository: 'ACME/Widgets' }),
      );
      const findings = findingsOf(first);
      const { summary: s, failedStep: f } = findings;
      const [step] = findings.nextSteps;
      const text = [s, f, step?.reason ?? ''].find((t) => t.length > 1e3) ?? '';
      const cut = cutOf(text);

      expect(first.isError).not.toBe(true);
      expect(cut).toMatchObject({ kind: 'text', notes: 1 });
      expect(long.startsWith(cut.kept)).toBe(true);
      expect(cut.kept.length + cut.missing).toBe(long.length);
      expect(resultChars(first)).toBeLessThanOrEqual(20_000);
      expect(resultChars(first)).toBeGreaterThan(19_990);
      expect({ ...findings, evidenceLines: [2] }).toEqual({
        ...answer,
        ...fields(text),
        evidence: [{ line: 2, text: `npm ERR! code E404 ${LOG_LINE}` }],
      });
      expect(again.structuredContent).toEqual(first.structuredContent);
      expect(model.requests).toHaveLength(1);
      expect(costs()).toEqual([FAKE_USAGE.costUsd, 0]);
    },
  );

  it('gives a report that already fits unchanged, with no note', async () => {
    const { evidenceLines, ...fields } = {
      ...answer,
      summary: 'S'.repeat(8_000),
    };
    const model = createFakeModel([{ answer: { ...fields, evidenceLines } }]);
    const { client } = await setup(model);
    const result = await client.callTool(explain());

    expect(findingsOf(result)).toEqual({
      ...fields,
      evidence: [{ line: 2, text: `npm ERR! code E404 ${LOG_LINE}` }],
    });
    expect(JSON.stringify(result)).not.toMatch(/cut: \d+ more characters/);
  });

  it('cuts the longest texts, as the gate counts them, down to the same size, and keeps the shorter ones whole', async () => {
    // 4,000 characters that JSON writes with six each: the longest in the result, but the
    // shortest of the three by their number of characters.
    const summary = '\u001f'.repeat(4_000);
    const cause = 'c'.repeat(9_000);
    const failedStep = 'f'.repeat(6_000);
    const model = createFakeModel([
      { answer: { ...answer, summary, cause, failedStep } },
    ]);
    const { client } = await setup(model);
    const result = await client.callTool(explain());
    const findings = findingsOf(result);
    const cutSummary = cutOf(findings.summary);
    const cutCause = cutOf(findings.cause);

    expect(result.isError).not.toBe(true);
    expect(cutSummary).toMatchObject({ kind: 'text', notes: 1 });
    expect(cutCause).toMatchObject({ kind: 'text', notes: 1 });
    expect(summary.startsWith(cutSummary.kept)).toBe(true);
    expect(cause.startsWith(cutCause.kept)).toBe(true);
    expect(findings.failedStep).toBe(failedStep);
    expect(
      Math.abs(jsonChars(findings.summary) - jsonChars(findings.cause)),
    ).toBeLessThanOrEqual(6);
    expect(jsonChars(findings.cause)).toBeGreaterThan(jsonChars(failedStep));
    expect(resultChars(result)).toBeLessThanOrEqual(20_000);
    expect(resultChars(result)).toBeGreaterThan(19_990);
  });

  it('cuts evidence lines a second time with one note, which counts from the whole line in the log', async () => {
    const line = '\u001f'.repeat(3_000);
    const model = createFakeModel([
      { answer: { ...answer, evidenceLines: [1, 2, 3, 4, 5] } },
    ]);
    const { client } = await setup(model, {
      log: `${Array(5).fill(`${TIMESTAMP}${line}`).join('\n')}\ndone`,
    });
    const result = await client.callTool(explain());
    const { evidence } = findingsOf(result);

    expect(result.isError).not.toBe(true);
    expect(evidence.map((e) => e.line)).toEqual([1, 2, 3, 4, 5]);
    for (const { text } of evidence) {
      const cut = cutOf(text);
      expect(cut).toMatchObject({ kind: 'line', notes: 1 });
      expect(line.startsWith(cut.kept)).toBe(true);
      expect(cut.kept.length).toBeLessThan(2_000);
      expect(cut.kept.length + cut.missing).toBe(line.length);
    }
    const sizes = evidence.map((e) => jsonChars(e.text));
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(6);
    expect(resultChars(result)).toBeLessThanOrEqual(20_000);
    expect(model.requests).toHaveLength(1);
  });

  it.each([
    ['no failure found', 'high', undefined],
    ['could not determine', 'low', [{ action: long, reason: 'r' }]],
  ])(
    'cuts the texts of a "%s" report too',
    async (status, confidence, nextSteps) => {
      const sent = { status, summary: long, confidence };
      const model = createFakeModel([
        { answer: { ...sent, ...(nextSteps && { nextSteps }) } },
      ]);
      const { client } = await setup(model);
      const result = await client.callTool(explain());
      const findings = findingsOf(result);

      expect(result.isError).not.toBe(true);
      expect(cutOf(findings.summary)).toMatchObject({ kind: 'text', notes: 1 });
      if (nextSteps) {
        expect(cutOf(findings.nextSteps[0]?.action ?? '').kind).toBe('text');
        expect(findings.nextSteps[0]?.reason).toBe('r');
      }
      expect(resultChars(result)).toBeLessThanOrEqual(20_000);
    },
  );

  it('never splits an emoji at the 2,000th character of an evidence line', async () => {
    const line = `a${'😀'.repeat(1_500)}`;
    const model = createFakeModel([{ answer }]);
    const { client } = await setup(model, { log: `Run npm ci\n${line}\ndone` });
    const result = await client.callTool(explain());
    const cut = cutOf(findingsOf(result).evidence[0]?.text ?? '');

    expect(cut).toMatchObject({ kind: 'line', notes: 1 });
    expect(cut.kept).toBe(line.slice(0, 1_999));
    expect(cut.missing).toBe(line.length - 1_999);
  });

  it.each([
    ['an even', ''],
    ['an odd', 'a'],
  ])(
    'never splits an emoji when it cuts a text, from %s start',
    async (_, start) => {
      const summary = `${start}${'😀'.repeat(15_000)}`;
      const model = createFakeModel([{ answer: { ...answer, summary } }]);
      const { client } = await setup(model);
      const result = await client.callTool(explain());
      const cut = cutOf(findingsOf(result).summary);

      expect(cut.kind).toBe('text');
      expect(cut.kept.isWellFormed()).toBe(true);
      expect(summary.startsWith(cut.kept)).toBe(true);
      expect(cut.kept.length + cut.missing).toBe(summary.length);
      expect(resultChars(result)).toBeLessThanOrEqual(20_000);
    },
  );

  it('fits every generated report, cutting only its free texts, each with one note, to about one size', async () => {
    const random = seededRandom(20261224);
    const pick = <T>(items: readonly T[]) => items[random(items.length)] as T;
    const text = () =>
      Array.from({ length: 1 + random(pick([10, 800, 4_000, 9_000])) }, () =>
        pick(['a', ' ', 'é', '\u001f', '😀']),
      ).join('');
    for (let run = 0; run < 25; run += 1) {
      const lines = Array.from({ length: 5 }, text);
      const steps = Array.from({ length: random(4) }, () => ({
        action: text(),
        reason: text(),
      }));
      const status = pick([
        'failure found',
        'no failure found',
        'could not determine',
      ] as const);
      const sent: Partial<Omit<Findings, 'evidence'>> & {
        [key in 'status' | 'confidence' | 'category']?: string;
      } & { summary: string; evidenceLines?: number[] } =
        status === 'failure found'
          ? {
              ...answer,
              summary: text(),
              failedStep: text(),
              cause: text(),
              evidenceLines: [...new Set([1, 2, 3].map(() => 1 + random(5)))],
              nextSteps: steps.length > 0 ? steps : answer.nextSteps,
            }
          : { status, summary: text(), confidence: 'low', nextSteps: steps };
      if (status === 'no failure found') delete sent.nextSteps;
      const model = createFakeModel([{ answer: sent }]);
      const { client } = await setup(model, {
        log: `${lines.map((l, i) => (i % 2 ? TIMESTAMP : '') + l).join('\n')}\ndone`,
      });
      const result = await client.callTool(explain());
      const { untrusted: found, ...facts } = result.structuredContent as {
        untrusted: Partial<Findings> & Record<string, unknown>;
      };

      expect(result.isError).not.toBe(true);
      expect(resultChars(result)).toBeLessThanOrEqual(20_000);
      expect(model.requests).toHaveLength(1);
      expect(facts).toEqual({
        formatVersion: 1,
        repository: 'acme/widgets',
        jobId: 42,
        reportFormatVersion: 1,
        contextNotes: { linesSeen: [{ from: 1, to: 6 }], redacted: {} },
      });
      for (const key of ['status', 'category', 'confidence'] as const) {
        expect(found[key]).toBe(sent[key]);
      }
      expect(found.evidence?.map((e) => e.line)).toEqual(sent.evidenceLines);
      expect(found.nextSteps?.length).toBe(sent.nextSteps?.length);
      const pairs = [
        [sent.summary, found.summary],
        [sent.failedStep, found.failedStep],
        [sent.cause, found.cause],
        ...(sent.nextSteps ?? []).flatMap((step, i) => [
          [step.action, found.nextSteps?.[i]?.action],
          [step.reason, found.nextSteps?.[i]?.reason],
        ]),
        ...(sent.evidenceLines ?? []).map((n, i) => [
          lines[n - 1],
          found.evidence?.[i]?.text,
          'line',
        ]),
      ].filter(([whole]) => whole !== undefined) as [string, string, string?][];
      const largest = Math.max(...pairs.map(([, out]) => jsonChars(out)));
      let cutForSize = 0;
      for (const [whole, out, kind = 'text'] of pairs) {
        const cut = cutOf(out);
        expect(cut.notes).toBe(out === whole ? 0 : 1);
        if (out === whole) continue;
        expect(cut.kind).toBe(kind);
        expect(cut.kept.isWellFormed()).toBe(true);
        expect(whole.startsWith(cut.kept)).toBe(true);
        expect(cut.kept.length + cut.missing).toBe(whole.length);
        // A line kept at 2,000 characters, or 1,999 before an emoji, had only the cut of a page.
        if (kind === 'text' || cut.kept.length < 1_999) {
          cutForSize += 1;
          expect(jsonChars(out)).toBeGreaterThanOrEqual(largest - 6);
        }
      }
      if (cutForSize > 0) {
        expect(resultChars(result)).toBeGreaterThan(20_000 - 7 * pairs.length);
      }
    }
  });
});
