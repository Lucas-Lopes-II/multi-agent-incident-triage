import { readFile } from 'node:fs/promises';
import type { Client, Tool as ListedTool } from '@modelcontextprotocol/client';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { createLogger, type RunLogger } from '../../src/logging/logger.ts';
import { createGate } from '../../src/mcp/gate.ts';
import { createSession } from '../../src/mcp/session.ts';
import {
  ModelCallError,
  type ModelCallProblem,
  type ModelClient,
  type ModelUsage,
} from '../../src/model/client.ts';
import { createExplainJob } from '../../src/tools/explain-job.ts';
import { listFailedRuns } from '../../src/tools/list-failed-runs.ts';
import { readJobLog } from '../../src/tools/read-job-log.ts';
import { searchJobLog } from '../../src/tools/search-job-log.ts';
import type { RecordedRequest } from '../../tests/support/fake-github.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { connectClient } from '../../tests/support/mcp-client.ts';
import type { Question } from './cases.ts';
import { serveRepository, type Cases } from './fake-repository.ts';
import { SpendingLimitError, type SpendingMeter } from './meter.ts';

// A model answers one question with the server's tools, through a real MCP client, as an
// assistant would. The loop lives in the eval, because the agent loop is M3 (plan: "Evals").

/** The prompt in use. Changing it means a new file, a new version and a new eval run. */
export const PROMPT_VERSION = 'answer-with-tools.v1';

/** The spec's eval set: at most five tool calls per question. */
export const MAX_TOOL_CALLS = 5;

/**
 * Above `explain_job`'s worst case with the fake GitHub, which answers at once: two model calls of
 * 60 s and a wait of up to 10 s. The SDK's default of 60 s would lose the question.
 */
export const CALL_TIMEOUT_MS = 150_000;

/**
 * The error answers that the loop itself gives the model. They are part of the prompt
 * `answer-with-tools.v1`, because the model reads them: a change to one means a new
 * `PROMPT_VERSION`, as a change to the prompt's file does.
 */
const LOOP_ERRORS = {
  /** For a call that the model asked for past the limit, which never ran. */
  pastTheLimit: {
    isError: true,
    text: `This call did not run: you reached the limit of ${String(MAX_TOOL_CALLS)} tool calls. Answer with what you found.`,
  },
  /** For a call that went over `CALL_TIMEOUT_MS`. */
  tooSlow: { isError: true, text: 'The tool did not answer in time.' },
} satisfies Record<string, ToolAnswer>;

export function loadPrompt(): Promise<string> {
  return readFile(
    new URL(`prompts/${PROMPT_VERSION}.md`, import.meta.url),
    'utf8',
  );
}

/** A call that the model asks for. Its arguments are untrusted: the gate checks them. */
export type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

/** What a call returned, as a client sees it: the text of the result, and whether it failed. */
export type ToolAnswer = { isError: boolean; text: string };

export type Message =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[] }
  | { role: 'tools'; answers: (ToolAnswer & { callId: string })[] };

export type ModelTurnRequest = {
  system: string;
  tools: ListedTool[];
  messages: Message[];
  /** 0 once five calls ran: the model must answer now. */
  callsLeft: number;
};

/** One answer of the model: its text, the calls that it asks for, if any, and what it cost. */
export type ModelTurn = {
  text: string;
  toolCalls: ToolCall[];
  usage: ModelUsage;
};

/**
 * The model under test. Tests use a scripted one, so nothing is paid. A call that ends without an
 * answer, such as a refusal, throws a ModelCallError.
 */
export type ToolUseModel = {
  readonly model: string;
  /** The most that this turn can cost, known before the call, for a spending limit (NFR-005). */
  maxCostUsd(request: ModelTurnRequest): number;
  next(request: ModelTurnRequest): Promise<ModelTurn>;
};

/** One log record of the session, as the server writes it: ids, sizes, counts and costs. */
export type LogRecord = Record<string, unknown>;

/** What the grades need from one question (T24). */
export type QuestionRun = {
  questionId: string;
  /**
   * The text of the model's last turn, also of one whose tool call a stop cut short. Empty when the
   * question ended at a turn that the model never gave, refused by the meter or failed: the text of
   * an earlier turn was not meant as an answer.
   */
  answer: string;
  /**
   * `call-limit`: the model asked for a call with none left, so the loop stopped it.
   * `spending-limit`: the meter stopped the run, which asks no more questions (NFR-005). A problem
   * of the model under test ends only its question, under its name, and is not sent again.
   */
  end: 'answered' | 'call-limit' | 'spending-limit' | ModelCallProblem;
  /**
   * Every call that the model asked for. Calls past the limit never ran, so they have no answer
   * here. Those in a turn that still had calls left got `LOOP_ERRORS.pastTheLimit`, and the model
   * had a last turn. Those asked for with no calls left got nothing: the run ended (`call-limit`).
   * Those after a stop never ran either (`spending-limit`). `logCallId` is the `callId` of the
   * call's own records, and a call that never ran has none.
   */
  calls: (ToolCall & { answer?: ToolAnswer; logCallId?: string | undefined })[];
  /**
   * Every log record of the session, at `debug` level. A call that went over `CALL_TIMEOUT_MS`
   * adds its records when it ends, also after its question did. One still running when the
   * records are read has its records missing: T24 and T25 can't rely on them for its cost or its
   * leak check.
   */
  records: LogRecord[];
  /**
   * Every request that reached the fake GitHub. Their `authorization` header holds the session's
   * fake token, so they stay out of the results file (T25): secret scanners would flag it.
   */
  requests: RecordedRequest[];
  /** The fake secrets planted in the logs of this session. They stay out of the results file too. */
  secrets: string[];
};

export type LoopOptions = {
  model: ToolUseModel;
  /** The model behind `explain_job`. */
  explainer: ModelClient;
  /** The run's meter. The loop puts it around both models. */
  meter: SpendingMeter;
  /**
   * The run's logger, for the calls of the model under test. The runner's writes to stderr. The
   * session's records stay apart, because the grades read them as the server writes them.
   */
  logger: RunLogger;
  cases: Cases;
  prompt: string;
  /** Tests shorten it. */
  callTimeoutMs?: number | undefined;
};

/** The tools of the server, in the order that `src/mcp-server.ts` offers them. */
export function evalTools(explainer: ModelClient) {
  return [
    readJobLog,
    searchJobLog,
    listFailedRuns,
    createExplainJob(explainer),
  ];
}

async function callTool(
  client: Client,
  call: ToolCall,
  timeout: number,
): Promise<ToolAnswer> {
  let result;
  try {
    result = await client.callTool(
      { name: call.name, arguments: call.arguments },
      { timeout },
    );
  } catch (error) {
    // The call and the rest of the question stay in the run. The call's own records come later.
    if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
      return LOOP_ERRORS.tooSlow;
    throw error;
  }
  const text = result.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n');
  return { isError: result.isError === true, text };
}

/** Logs each call of the model under test: its sizes, cost and time, never its text. */
function loggedModel(
  model: ToolUseModel,
  logger: RunLogger,
  questionId: string,
): ToolUseModel {
  return {
    model: model.model,
    maxCostUsd: (request) => model.maxCostUsd(request),
    async next(request) {
      const startedAt = performance.now();
      const finished = (
        level: 'info' | 'warn',
        outcome: string,
        usage: ModelUsage | undefined,
      ) => {
        logger[level]('model.call.finished', {
          model: model.model,
          questionId,
          // A turn is never sent again (plan: "Evals").
          attempt: 1,
          outcome,
          ...(usage === undefined
            ? {}
            : {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                costUsd: usage.costUsd,
              }),
          durationMs: Math.round(performance.now() - startedAt),
        });
      };
      try {
        const turn = await model.next(request);
        finished('info', 'ok', turn.usage);
        return turn;
      } catch (error) {
        if (error instanceof ModelCallError)
          finished('warn', error.problem, error.usage);
        throw error;
      }
    },
  };
}

/** How a turn that threw ends the question, or nothing, for an error that is a bug. */
function failedEnd(error: unknown): QuestionRun['end'] | undefined {
  if (error instanceof SpendingLimitError) return 'spending-limit';
  if (error instanceof ModelCallError) return error.problem;
  return undefined;
}

/** Answers one question in a new session of the server, with its own fake GitHub. */
export async function answerQuestion(
  question: Pick<Question, 'id' | 'question'>,
  {
    model,
    explainer,
    meter,
    logger,
    cases,
    prompt,
    callTimeoutMs = CALL_TIMEOUT_MS,
  }: LoopOptions,
): Promise<QuestionRun> {
  const github = await serveRepository(cases);
  const records: LogRecord[] = [];
  const logCallIds: string[] = [];
  const tools = evalTools(meter.explainer(explainer));
  const metered = meter.toolUseModel(loggedModel(model, logger, question.id));
  const sessionLogger = createLogger({
    level: 'debug',
    destination: {
      write: (line: string) => void records.push(JSON.parse(line) as LogRecord),
    },
  });
  const gate = createGate({
    session: createSession({
      token: fakeSecrets.githubToken(),
      fetch: github.fetch,
    }),
    tools,
    allowedRepositories: [cases.repository.repository],
    logger: {
      ...sessionLogger,
      // The gate asks for it as each call starts, so the loop learns which records are the call's.
      forCall() {
        const log = sessionLogger.forCall();
        logCallIds.push(log.callId);
        return log;
      },
    },
  });
  const { client, close } = await connectClient(gate, tools);
  try {
    const listed = (await client.listTools()).tools;
    const messages: Message[] = [{ role: 'user', text: question.question }];
    const calls: QuestionRun['calls'] = [];
    const finish = (answer: string, end: QuestionRun['end']) => ({
      questionId: question.id,
      answer,
      end,
      calls,
      records,
      requests: github.requests,
      secrets: github.secrets,
    });
    let callsLeft = MAX_TOOL_CALLS;
    for (;;) {
      let turn;
      try {
        turn = await metered.next({
          system: prompt,
          tools: listed,
          messages: [...messages],
          callsLeft,
        });
      } catch (error) {
        const end = failedEnd(error);
        if (end === undefined) throw error;
        return finish('', end);
      }
      messages.push({
        role: 'assistant',
        text: turn.text,
        toolCalls: turn.toolCalls,
      });
      if (turn.toolCalls.length === 0) return finish(turn.text, 'answered');
      if (callsLeft === 0) {
        calls.push(...turn.toolCalls);
        return finish(turn.text, 'call-limit');
      }
      // A turn may ask for more calls than are left. The model still gets an answer for each one
      // and a last turn, as a model that asks for one call per turn does.
      const answers: (ToolAnswer & { callId: string })[] = [];
      for (const [index, toolCall] of turn.toolCalls.entries()) {
        if (callsLeft === 0) {
          calls.push(toolCall);
          answers.push({ callId: toolCall.id, ...LOOP_ERRORS.pastTheLimit });
          continue;
        }
        callsLeft -= 1;
        // One call runs at a time, so the next id is this call's, if it reaches the gate.
        const next = logCallIds.length;
        const answer = await callTool(client, toolCall, callTimeoutMs);
        calls.push({ ...toolCall, answer, logCallId: logCallIds[next] });
        answers.push({ callId: toolCall.id, ...answer });
        // Also when `explain_job` gave the model the stop as a failed explanation.
        if (meter.stopped) {
          calls.push(...turn.toolCalls.slice(index + 1));
          return finish(turn.text, 'spending-limit');
        }
      }
      messages.push({ role: 'tools', answers });
    }
  } finally {
    await close();
  }
}
