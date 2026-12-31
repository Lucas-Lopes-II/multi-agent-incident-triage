import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/logging/logger.ts';
import { DESCRIPTIONS_VERSION } from '../../src/mcp/descriptions.ts';
import { createFakeModel, FAKE_USAGE } from '../../src/model/fake.ts';
import { PRICES_CHECKED_ON } from '../../src/model/pricing.ts';
import { PROMPT_VERSION as EXPLAINER_PROMPT_VERSION } from '../../src/model/request.ts';
import type { ModelAnswer } from '../../src/report/schema.ts';
import { loadCases } from './cases.ts';
import { createToolUseModel } from './model.ts';
import {
  loadPrompt,
  PROMPT_VERSION,
  type ModelTurn,
  type ModelTurnRequest,
  type ToolCall,
  type ToolUseModel,
} from './loop.ts';
import {
  estimate,
  failed,
  main,
  runEval,
  writeResults,
  type EvalResults,
} from './run.ts';

const cases = await loadCases();
const prompt = await loadPrompt();
const REPOSITORY = cases.repository.repository;
const TURN_USAGE = { inputTokens: 2_000, outputTokens: 100, costUsd: 0.002 };
const turn = (text: string, ...toolCalls: ToolCall[]): ModelTurn => ({
  text,
  toolCalls,
  usage: TURN_USAGE,
});

/** Plays its turns in order across the questions, then answers each turn with no call. */
function scriptedModel(turns: ModelTurn[], mostUsd = () => 0.01) {
  const requests: ModelTurnRequest[] = [];
  const model: ToolUseModel = {
    model: 'scripted',
    maxCostUsd: mostUsd,
    next(request) {
      requests.push(request);
      return Promise.resolve(turns.shift() ?? turn('I could not tell.'));
    },
  };
  return { model, requests };
}

/** The Messages API: each call gets the next content, as raw JSON, then the last one again. */
function messagesApi(...contents: string[]) {
  return vi.fn(() => {
    const content =
      (contents.length > 1 ? contents.shift() : contents[0]) ?? '';
    // As the API does, a content that asks for a call stops at `tool_use`.
    const stop = content.includes('"tool_use"') ? 'tool_use' : 'end_turn';
    return Promise.resolve(
      new Response(
        `{"id":"msg_1","type":"message","role":"assistant","model":"claude-haiku-5-5","content":${content},"stop_reason":"${stop}","stop_sequence":null,"usage":{"input_tokens":2000,"output_tokens":100}}`,
        { headers: { 'content-type': 'application/json' } },
      ),
    );
  });
}
const TEXT_ONLY = '[{"type":"text","text":"I could not tell."}]';

const evaluate = (model: ToolUseModel, explainer = createFakeModel([])) =>
  runEval({
    cases,
    model,
    explainer,
    prompt,
    date: '2026-12-25',
    logger: createLogger({ destination: { write: () => undefined } }),
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the runner of the tool-use eval', () => {
  it('prints the number of questions, the typical cost and the spending limit', () => {
    expect(estimate(20)).toMatch(/^20 questions: about US\$0\.10 /);
    expect(estimate(20)).toContain("the plan's guess");
    expect(estimate(20)).toContain('US$0.50 or more');
  });

  it('asks every question and writes the versions, the prices and the cost of each', async () => {
    const { model, requests } = scriptedModel([]);
    const results = await evaluate(model);

    expect(requests).toHaveLength(cases.questions.length);
    expect(results).toMatchObject({
      date: '2026-12-25',
      model: 'scripted',
      explainerModel: 'fake',
      promptVersions: {
        modelUnderTest: PROMPT_VERSION,
        toolDescriptions: DESCRIPTIONS_VERSION,
        explainer: EXPLAINER_PROMPT_VERSION,
      },
      pricesCheckedOn: PRICES_CHECKED_ON,
      stopped: false,
    });
    expect(results.costUsd).toBeCloseTo(
      cases.questions.length * TURN_USAGE.costUsd,
    );
    expect(results.questions.map(({ end }) => end)).toEqual(
      cases.questions.map(() => 'answered'),
    );
    expect(results.questions[0]?.costUsd).toBe(TURN_USAGE.costUsd);
    expect(results.checks.map(({ name }) => name)).toContain('Secret leaks');
  });

  it("NFR-005: a question's cost comes from the meter, explain_job's included", async () => {
    const answer: ModelAnswer = {
      status: 'could not determine',
      summary: 'No error line.',
      confidence: 'low',
    };
    const explain: ToolCall = {
      id: 'c1',
      name: 'explain_job',
      arguments: { repository: REPOSITORY, jobId: 7001 },
    };
    const { model } = scriptedModel([turn('', explain), turn('Done.')]);
    const results = await evaluate(model, createFakeModel([{ answer }]));

    expect(results.questions[0]?.costUsd).toBe(
      2 * TURN_USAGE.costUsd + FAKE_USAGE.costUsd,
    );
    expect(results.questions[1]?.costUsd).toBe(TURN_USAGE.costUsd);
    // What the explainer spent of it, as its events say, and only of the call that asked it.
    expect(results.questions[0]?.calls).toEqual([
      {
        tool: 'explain_job',
        arguments: explain.arguments,
        isError: false,
        modelCalls: [
          {
            model: 'fake',
            attempt: 1,
            ...FAKE_USAGE,
            durationMs: expect.any(Number) as unknown,
          },
        ],
      },
    ]);
  });

  it('NFR-005: a stop asks no more questions, keeps the answers before it, and fails', async () => {
    let calls = 0;
    // The third turn could bring the total to US$0.50, so the meter refuses it.
    const { model, requests } = scriptedModel([], () =>
      (calls += 1) === 3 ? 0.5 : 0.01,
    );
    const results = await evaluate(model);

    expect(requests).toHaveLength(2);
    expect(results.stopped).toBe(true);
    expect(results.questions.map(({ end }) => end)).toEqual([
      'answered',
      'answered',
      'spending-limit',
      ...cases.questions.slice(3).map(() => 'not asked'),
    ]);
    expect(results.questions.slice(2).map(({ costUsd }) => costUsd)).toEqual(
      cases.questions.slice(2).map(() => 0),
    );
    expect(failed(results)).toBe(true);
  });

  it('NFR-005: a call nested 10,000 levels deep ends only its question, and every question is written', async () => {
    // Too deep for the MCP client, which turns the arguments into JSON.
    const deep = `{"jobId":${'['.repeat(10_000)}${']'.repeat(10_000)}}`;
    const call = `[{"type":"tool_use","id":"toolu_1","name":"read_job_log","input":${deep}}]`;
    const fetch = messagesApi(call, TEXT_ONLY);
    const results = await evaluate(
      createToolUseModel({ apiKey: 'my-fake-key', fetch }),
    );

    expect(results.questions.map(({ end }) => end)).toEqual([
      'api-error',
      ...cases.questions.slice(1).map(() => 'answered'),
    ]);
    expect(fetch).toHaveBeenCalledTimes(cases.questions.length);
  });

  it('fails when a check fails or the run stopped, and only then', async () => {
    const results = await evaluate(scriptedModel([]).model);
    const ok: EvalResults = {
      ...results,
      stopped: false,
      checks: results.checks.map((check) => ({ ...check, passed: true })),
    };
    expect(failed(ok)).toBe(false);
    expect(failed({ ...ok, stopped: true })).toBe(true);
    const missed = results.checks.map((check) => ({ ...check, passed: false }));
    expect(failed({ ...ok, checks: missed })).toBe(true);
  });

  it('never replaces a results file, even of a run that started at the same time', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'eval-tools-'));
    const path = join(folder, 'results', '2026-12-25-scripted.json');
    const results = await evaluate(scriptedModel([]).model);
    await writeResults(path, results);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(results);
    await expect(writeResults(path, results)).rejects.toThrow(/EEXIST/);
  });

  describe('the command', () => {
    it('without --yes, prints the estimate and calls nothing, also without a key', async () => {
      const printed: unknown[] = [];
      vi.spyOn(console, 'log').mockImplementation((line) => printed.push(line));
      const folder = await mkdtemp(join(tmpdir(), 'eval-tools-'));

      await expect(main([], {}, folder)).resolves.toBe(0);
      expect(printed[0]).toBe(estimate(cases.questions.length));
      expect(await readdir(folder)).toEqual([]);
    });

    it('with --yes, writes one file and fails, and a second run stops before any call', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const fetch = messagesApi(TEXT_ONLY);
      vi.stubGlobal('fetch', fetch);
      const folder = await mkdtemp(join(tmpdir(), 'eval-tools-'));
      const env = { ANTHROPIC_API_KEY: 'my-fake-key' };

      // No answer has its facts, so 'Correct answers' fails.
      await expect(main(['--yes'], env, folder)).resolves.toBe(1);
      expect(await readdir(folder)).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(cases.questions.length);
      await expect(main(['--yes'], env, folder)).rejects.toThrow(
        /already exists/,
      );
      expect(fetch).toHaveBeenCalledTimes(cases.questions.length);
    });

    it('with --yes, stops before any work if ANTHROPIC_API_KEY is missing', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      // In case the check is gone: no request may leave the test.
      const fetch = vi.fn(() => Promise.reject(new Error('No network.')));
      vi.stubGlobal('fetch', fetch);
      const folder = await mkdtemp(join(tmpdir(), 'eval-tools-'));

      await expect(main(['--yes'], {}, folder)).rejects.toThrow(
        'ANTHROPIC_API_KEY is not set',
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(await readdir(folder)).toEqual([]);
    });
  });
});
