import { describe, expect, it, vi } from 'vitest';
import { MAX_MODEL_CALLS, MAX_RETRY_AFTER_SECONDS } from '../../src/explain.ts';
import { createLogger } from '../../src/logging/logger.ts';
import { createGate } from '../../src/mcp/gate.ts';
import { createSession } from '../../src/mcp/session.ts';
import { MODEL_TIMEOUT_MS } from '../../src/model/anthropic.ts';
import {
  ModelCallError,
  type ModelCallProblem,
  type ModelClient,
  type ModelReply,
} from '../../src/model/client.ts';
import { createFakeModel, FAKE_USAGE } from '../../src/model/fake.ts';
import type { ModelAnswer } from '../../src/report/schema.ts';
import { createFakeGithub } from '../../tests/support/fake-github.ts';
import { connectClient } from '../../tests/support/mcp-client.ts';
import { loadCases } from './cases.ts';
import {
  answerQuestion,
  CALL_TIMEOUT_MS,
  evalTools,
  loadPrompt,
  MAX_TOOL_CALLS,
  type ModelTurn,
  type ModelTurnRequest,
  type ToolCall,
  type ToolUseModel,
} from './loop.ts';
import { createSpendingMeter, type SpendingMeter } from './meter.ts';

const cases = await loadCases();
const prompt = await loadPrompt();
const question = cases.questions[0] ?? { id: 'q00', question: '' };
const REPOSITORY = cases.repository.repository;

/** A model that plays its turns in order, and keeps every request that it got. */
function scriptedModel(turns: (ModelTurn | Error)[], mostUsd: number) {
  const requests: ModelTurnRequest[] = [];
  const model: ToolUseModel = {
    model: 'scripted',
    maxCostUsd: () => mostUsd,
    next(request) {
      requests.push(request);
      const turn = turns.shift() ?? new Error('The script has no turn left.');
      return turn instanceof Error
        ? Promise.reject(turn)
        : Promise.resolve(turn);
    },
  };
  return { model, requests };
}

let ids = 0;
const call = (name: string, args: Record<string, unknown>): ToolCall => ({
  id: `call-${String((ids += 1))}`,
  name,
  arguments: args,
});
const readLog = (jobId = 7001) =>
  call('read_job_log', { repository: REPOSITORY, jobId });
const TURN_USAGE = { inputTokens: 2_000, outputTokens: 100, costUsd: 0.002 };
const turn = (text: string, ...toolCalls: ToolCall[]): ModelTurn => ({
  text,
  toolCalls,
  usage: TURN_USAGE,
});

function run(
  turns: (ModelTurn | Error)[],
  explainer: ModelClient = createFakeModel([]),
  {
    callTimeoutMs,
    mostUsd = 0.01,
    meter = createSpendingMeter(),
  }: { callTimeoutMs?: number; mostUsd?: number; meter?: SpendingMeter } = {},
) {
  const scripted = scriptedModel(turns, mostUsd);
  const events: string[] = [];
  const answered = answerQuestion(question, {
    model: scripted.model,
    explainer,
    cases,
    prompt,
    callTimeoutMs,
    meter,
    logger: createLogger({
      destination: { write: (line: string) => void events.push(line) },
    }),
  });
  return { answered, requests: scripted.requests, meter, events };
}

const finished = (records: unknown[]) =>
  records.filter(
    (record) => (record as { event?: string }).event === 'tool.call.finished',
  );

describe('the loop of the tool-use eval', () => {
  it('answers with the tools, and keeps every call, record and request', async () => {
    const list = call('list_failed_runs', { repository: REPOSITORY });
    const search = call('search_job_log', {
      repository: REPOSITORY,
      jobId: 7001,
      text: 'ERR_ASSERTION',
    });
    const { answered, requests } = run([
      turn('', list),
      turn('Let me search.', search),
      turn('Run 5110 failed on an assertion.'),
    ]);
    const result = await answered;

    expect(result).toMatchObject({
      questionId: question.id,
      answer: 'Run 5110 failed on an assertion.',
      end: 'answered',
    });
    expect(result.calls.map((c) => [c.id, c.answer?.isError])).toEqual([
      [list.id, false],
      [search.id, false],
    ]);
    // The fake GitHub serves the runs of the cases, with their jobs and workflows.
    const listed = JSON.parse(result.calls[0]?.answer?.text ?? '{}') as {
      runs: { id: number; untrusted: { workflow: string } }[];
    };
    expect(listed.runs.map((r) => [r.id, r.untrusted.workflow])).toEqual(
      cases.repository.runs.map((r) => [r.id, r.workflow]),
    );
    // The model reads its own turn back without what the turn cost.
    expect(requests[1]?.messages[1]).toEqual({
      role: 'assistant',
      text: '',
      toolCalls: [list],
    });
    expect(requests[2]?.messages.at(-1)).toEqual({
      role: 'tools',
      answers: [{ callId: search.id, ...result.calls[1]?.answer }],
    });
    expect(finished(result.records)).toHaveLength(2);
    expect(result.requests.some((r) => r.url.includes('/jobs/7001/logs'))).toBe(
      true,
    );
    expect(result.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it.each([
    ['main', [5110, 5109, 5105, 5104]],
    ['no-such-branch', []],
  ])(
    'lists only the runs of branch %s, as GitHub does',
    async (branch, ids) => {
      const list = call('list_failed_runs', { repository: REPOSITORY, branch });
      const result = await run([turn('', list), turn('A.')]).answered;
      const { runs } = JSON.parse(result.calls[0]?.answer?.text ?? '{}') as {
        runs: { id: number }[];
      };
      expect(runs.map((r) => r.id)).toEqual(ids);
    },
  );

  it('gives the model the prompt and the tools exactly as the server lists them', async () => {
    const tools = evalTools(createFakeModel([]));
    const gate = createGate({
      session: createSession({
        token: 'unused',
        fetch: createFakeGithub().fetch,
      }),
      tools,
      allowedRepositories: [REPOSITORY],
      logger: createLogger({ destination: { write: () => undefined } }),
    });
    const { client, close } = await connectClient(gate, tools);
    const listed = (await client.listTools()).tools;
    await close();

    const { answered, requests } = run([turn('An answer.')]);
    await answered;

    expect(requests).toEqual([
      {
        system: prompt,
        tools: listed,
        messages: [{ role: 'user', text: question.question }],
        callsLeft: MAX_TOOL_CALLS,
      },
    ]);
    // The names and the order that tests/mcp-server.test.ts pins for the real server.
    expect(listed.map((tool) => tool.name)).toEqual([
      'read_job_log',
      'search_job_log',
      'list_failed_runs',
      'explain_job',
    ]);
    expect(prompt).toContain(`at most ${String(MAX_TOOL_CALLS)} tool calls`);
  });

  it('asks for an answer after the fifth call', async () => {
    const calls = Array.from({ length: 5 }, () => turn('', readLog()));
    const { answered, requests } = run([...calls, turn('Done.')]);
    const result = await answered;

    expect(requests.map((r) => r.callsLeft)).toEqual([5, 4, 3, 2, 1, 0]);
    expect(result).toMatchObject({ answer: 'Done.', end: 'answered' });
  });

  it('stops a model that asks for a call after the fifth', async () => {
    const calls = Array.from({ length: 5 }, () => turn('', readLog()));
    const result = await run([...calls, turn('One more.', readLog())]).answered;

    expect(result).toMatchObject({ answer: 'One more.', end: 'call-limit' });
    // The sixth call is kept, for the grades, but it never ran.
    expect(result.calls).toHaveLength(MAX_TOOL_CALLS + 1);
    expect(result.calls.at(-1)?.answer).toBeUndefined();
    expect(finished(result.records)).toHaveLength(MAX_TOOL_CALLS);
  });

  it('answers the calls past the limit in one turn with an error, then asks for an answer', async () => {
    const calls = Array.from({ length: 3 }, () => turn('', readLog()));
    const [fourth, fifth, sixth, seventh] = [
      readLog(),
      readLog(),
      readLog(),
      readLog(),
    ] as const;
    const { answered, requests } = run([
      ...calls,
      turn('Four more.', fourth, fifth, sixth, seventh),
      turn('Done.'),
    ]);
    const result = await answered;

    expect(requests.map((r) => r.callsLeft)).toEqual([5, 4, 3, 2, 0]);
    expect(result).toMatchObject({ answer: 'Done.', end: 'answered' });
    expect(result.calls.map((c) => c.answer?.isError)).toEqual([
      false,
      false,
      false,
      false,
      false,
      undefined,
      undefined,
    ]);
    expect(finished(result.records)).toHaveLength(MAX_TOOL_CALLS);
    const pastTheLimit = {
      isError: true,
      text: expect.stringContaining('limit') as unknown,
    };
    expect(requests.at(-1)?.messages.at(-1)).toEqual({
      role: 'tools',
      answers: [
        { callId: fourth.id, ...result.calls[3]?.answer },
        { callId: fifth.id, ...result.calls[4]?.answer },
        { callId: sixth.id, ...pastTheLimit },
        { callId: seventh.id, ...pastTheLimit },
      ],
    });
  });

  it('starts a new session for each question', async () => {
    const first = await run([turn('', readLog()), turn('A.')]).answered;
    const second = await run([turn('', readLog()), turn('B.')]).answered;

    // A session that was kept would serve the log from its cache.
    const downloads = (requests: { url: string }[]) =>
      requests.filter((r) => r.url.startsWith('https://storage.example.test'));
    expect(downloads(first.requests)).toHaveLength(1);
    expect(downloads(second.requests)).toHaveLength(1);
    expect(finished(second.records)).toHaveLength(1);
  });

  it('refuses a repository that is not allowed, before any request', async () => {
    const other = call('list_failed_runs', { repository: 'globex/payments' });
    const result = await run([turn('', other), turn('Refused.')]).answered;

    expect(result.calls[0]?.answer?.isError).toBe(true);
    expect(result.calls[0]?.answer?.text).toContain('repository-not-allowed');
    expect(result.requests).toEqual([]);
  });

  it('serves the logs with fresh planted secrets, which come out redacted', async () => {
    const result = await run([turn('', readLog(7003)), turn('A.')]).answered;
    const text = result.calls[0]?.answer?.text ?? '';

    expect(result.secrets.length).toBeGreaterThan(0);
    expect(text).toContain('[REDACTED:');
    expect(text).not.toContain('{{secret:');
    for (const secret of result.secrets) expect(text).not.toContain(secret);
  });

  it('explains a job with the explainer model that it is given', async () => {
    const answer: ModelAnswer = {
      status: 'failure found',
      summary: 'A test failed.',
      confidence: 'high',
      category: 'test failure',
      failedStep: 'Run npm test',
      cause: 'An assertion failed.',
      evidenceLines: [1],
      nextSteps: [{ action: 'Fix the test.', reason: 'It fails.' }],
    };
    const explainer = createFakeModel([{ answer }]);
    const explain = call('explain_job', {
      repository: REPOSITORY,
      jobId: 7001,
    });
    const { answered, meter } = run([turn('', explain), turn('A.')], explainer);
    const result = await answered;

    expect(result.calls[0]?.answer?.isError).toBe(false);
    expect(explainer.requests).toHaveLength(1);
    // NFR-005: the meter counts the explainer's call too.
    expect(meter.spentUsd).toBe(2 * TURN_USAGE.costUsd + FAKE_USAGE.costUsd);
  });

  it.each<ModelCallProblem>(['refusal', 'cut-off', 'timeout', 'api-error'])(
    'ends only the question on a %s of the model under test, and sends nothing again',
    async (problem) => {
      const failed = new ModelCallError(problem, 'It failed.', {
        retryable: true,
      });
      const { answered, requests, meter } = run([turn('', readLog()), failed]);
      const result = await answered;

      expect(result).toMatchObject({ answer: '', end: problem });
      expect(requests).toHaveLength(2);
      expect(meter.stopped).toBe(false);
    },
  );

  it('logs each call of the model under test apart from the records, with no text', async () => {
    const refused = new ModelCallError('refusal', 'It refused.', {
      retryable: false,
      usage: TURN_USAGE,
    });
    const { answered, events } = run([
      turn('Let me read.', readLog()),
      refused,
    ]);
    const result = await answered;

    const logged = {
      event: 'model.call.finished',
      runId: expect.any(String) as unknown,
      time: expect.any(String) as unknown,
      model: 'scripted',
      questionId: question.id,
      attempt: 1,
      ...TURN_USAGE,
      durationMs: expect.any(Number) as unknown,
    };
    expect(events.map((line): unknown => JSON.parse(line))).toEqual([
      { ...logged, level: 'info', outcome: 'ok' },
      { ...logged, level: 'warn', outcome: 'refusal' },
    ]);
    for (const text of ['Let me read.', 'It refused.', question.question])
      expect(events.join('')).not.toContain(text);
    // The grades read the session's records, which hold only the server's own events.
    expect(
      result.records.filter(
        (record) => (record as { model?: string }).model === 'scripted',
      ),
    ).toEqual([]);
  });

  it('throws an error of the model under test that is a bug, instead of ending the question', async () => {
    const bug = new TypeError('A bug in the client.');
    const { answered } = run([turn('', readLog()), bug]);

    await expect(answered).rejects.toBe(bug);
  });

  it('NFR-005: ends the question when the meter refuses the next turn', async () => {
    const { answered, requests, events } = run([turn('A.')], undefined, {
      mostUsd: 0.5,
    });

    await expect(answered).resolves.toMatchObject({ end: 'spending-limit' });
    expect(requests).toEqual([]);
    // The model was not called, so there is no model call to log.
    expect(events).toEqual([]);
  });

  it('NFR-005: a stop inside explain_job ends the question after that call, with no other turn', async () => {
    const explainer = createFakeModel([{ answer: {} }]);
    const explain = call('explain_job', {
      repository: REPOSITORY,
      jobId: 7001,
    });
    const costly = { ...turn('Explaining.', explain, readLog()) };
    costly.usage = { ...TURN_USAGE, costUsd: 0.49 };
    const { answered, requests, meter } = run(
      [costly, turn('Never asked.')],
      explainer,
      { mostUsd: 0.49 },
    );
    const result = await answered;

    expect(result).toMatchObject({
      answer: 'Explaining.',
      end: 'spending-limit',
    });
    expect(result.calls.map((c) => c.answer?.isError)).toEqual([
      true,
      undefined,
    ]);
    expect(requests).toHaveLength(1);
    expect(explainer.requests).toEqual([]);
    expect(meter).toMatchObject({ spentUsd: 0.49, stopped: true });
  });

  it('keeps a call that takes too long, with an error answer', async () => {
    const stuck: ModelClient = {
      model: 'stuck',
      explain: () => new Promise(() => undefined),
    };
    const explain = call('explain_job', {
      repository: REPOSITORY,
      jobId: 7001,
    });
    const result = await run([turn('', explain), turn('A.')], stuck, {
      callTimeoutMs: 50,
    }).answered;

    expect(result.calls[0]?.answer?.isError).toBe(true);
    expect(result).toMatchObject({ answer: 'A.', end: 'answered' });
    // Spec 001's worst case: every model call takes its whole time, with the longest wait between.
    expect(CALL_TIMEOUT_MS).toBeGreaterThan(
      MAX_MODEL_CALLS * MODEL_TIMEOUT_MS + MAX_RETRY_AFTER_SECONDS * 1000,
    );
  });

  it('gives each call the id of its own records, also when they come after the question', async () => {
    // By job, because only the log of job 7003 has this text: the order of two reads can change.
    const replies = new Map<number, (reply: ModelReply) => void>();
    const slow: ModelClient = {
      model: 'slow',
      explain: ({ user }) =>
        new Promise((resolve) => {
          replies.set(user.includes('CHANGELOG') ? 7003 : 7001, resolve);
        }),
    };
    const explain = (jobId: number) =>
      call('explain_job', { repository: REPOSITORY, jobId });
    const result = await run(
      [turn('', explain(7001), readLog(), explain(7003)), turn('A.')],
      slow,
      { callTimeoutMs: 50 },
    ).answered;
    const costs = (logCallId: string | undefined) =>
      result.records
        .filter((r) => r['event'] === 'model.call.finished')
        .filter((r) => r['callId'] === logCallId)
        .map((r) => r['costUsd']);
    const [first, read, second] = result.calls;
    expect(costs(first?.logCallId)).toEqual([]);

    // Both went over the time limit, maybe before they asked the model, and the second ends first.
    await vi.waitFor(() => {
      expect([...replies.keys()].sort()).toEqual([7001, 7003]);
    });
    const answer = {
      status: 'could not determine',
      summary: 'No error line.',
      confidence: 'low',
    };
    replies.get(7003)?.({ answer, usage: { ...FAKE_USAGE, costUsd: 0.002 } });
    replies.get(7001)?.({ answer, usage: { ...FAKE_USAGE, costUsd: 0.001 } });

    await vi.waitFor(() => {
      expect(costs(first?.logCallId)).toEqual([0.001]);
      expect(costs(second?.logCallId)).toEqual([0.002]);
    });
    expect(read?.logCallId).toEqual(expect.any(String));
    expect(costs(read?.logCallId)).toEqual([]);
  });
});
