import type { z } from 'zod';
import { GithubRequestError } from '../github/client.ts';
import { MAX_RESULT_CHARS } from '../job-log/page.ts';
import { JobLogError } from '../job-log/load.ts';
import { findAllowedRepository } from '../github/repositories.ts';
import type { CallLogger, ServerLogger } from '../logging/logger.ts';
import {
  errorResult,
  resultJson,
  successResult,
  ToolError,
  type ToolFailure,
  type ToolResult,
} from './result.ts';
import type { Session } from './session.ts';

export type ToolContext = {
  session: Session;
  /** The allowed repository, as the settings spell it: the only spelling that may reach a request. */
  repository: string;
  log: CallLogger;
};

export type ToolOutput = {
  /** Checked against the tool's result schema, and against the size limit. */
  data: Record<string, unknown>;
  /** What the call cost, for the record (only `explain_job` has one). */
  costUsd?: number;
};

export type Tool = {
  name: string;
  /** The schema that the client sees and the one that is checked are this same object. */
  inputSchema: z.ZodType<{ repository: string }>;
  resultSchema: z.ZodType;
  run(input: unknown, context: ToolContext): Promise<ToolOutput>;
};

/** Defines a tool whose `run` gets the input typed by its own schema. */
export function defineTool<S extends z.ZodType<{ repository: string }>>(tool: {
  name: string;
  inputSchema: S;
  resultSchema: z.ZodType;
  run(input: z.output<S>, context: ToolContext): Promise<ToolOutput>;
}): Tool {
  // `run` only ever gets what `inputSchema` parsed, so typing it as `unknown` is safe.
  return tool;
}

export type Gate = {
  call(name: string, args: unknown): Promise<ToolResult>;
};

export type GateOptions = {
  session: Session;
  tools: readonly Tool[];
  allowedRepositories: readonly string[];
  logger: ServerLogger;
  /** Tests replace the clock. It must never go back. */
  now?: () => number;
};

// GR-007: what the record says about the repository when there is no allowed one to name.
const NOT_ALLOWED = 'not allowed';
const NO_REPOSITORY = 'none';

const FAILURES = {
  unknownTool: {
    code: 'unknown-tool',
    message: 'This server has no tool with that name. List the tools again.',
  },
  invalidInput: {
    code: 'invalid-input',
    message:
      "The arguments do not match the tool's input schema. Check the names, the types and the limits, and call it again.",
  },
  notAllowed: {
    code: 'repository-not-allowed',
    message:
      'This repository is not on the list that this server may read. Ask the user to add it to TRIAGE_REPOSITORIES.',
  },
  invalidResult: {
    code: 'invalid-result',
    message:
      'The tool built a result that does not match its format, so it is not shown. Try again later.',
  },
  tooLarge: {
    code: 'result-too-large',
    message: `The result is over ${String(MAX_RESULT_CHARS)} characters, so it is not shown. Ask for less.`,
  },
  internal: {
    code: 'internal-error',
    message: 'Something went wrong inside the server. Try again later.',
  },
} satisfies Record<string, ToolFailure>;

/**
 * Errors that carry a code and a message that we wrote. A new `failure` value needs no change
 * here: the code and the message come from the error itself, so none can lose its message.
 */
function knownFailure(error: unknown): ToolFailure | undefined {
  if (
    error instanceof GithubRequestError ||
    error instanceof JobLogError ||
    error instanceof ToolError
  ) {
    return {
      code: error.failure,
      message: error.message,
      retryAfterSeconds:
        error instanceof JobLogError ? undefined : error.retryAfterSeconds,
    };
  }
  return undefined;
}

function repositoryOf(args: unknown, allowed: readonly string[]): string {
  const raw =
    typeof args === 'object' && args !== null && 'repository' in args
      ? args.repository
      : undefined;
  if (typeof raw !== 'string') return NO_REPOSITORY;
  return findAllowedRepository(allowed, raw) ?? NOT_ALLOWED;
}

/**
 * The one path of every call (plan: "The gate"): check the input, look the repository up, run
 * the tool, check the result, and write the record. It never throws and never writes what the
 * caller typed: a call that fails still gets its record.
 */
export function createGate(options: GateOptions): Gate {
  const { session, logger, allowedRepositories } = options;
  const now = options.now ?? (() => performance.now());
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));

  async function run(
    tool: Tool,
    args: unknown,
    repository: string,
    log: CallLogger,
  ): Promise<{ result: ToolResult; failure?: ToolFailure; costUsd?: number }> {
    const fail = (failure: ToolFailure) => ({
      result: errorResult(failure),
      failure,
    });
    const input = tool.inputSchema.safeParse(args);
    if (!input.success) return fail(FAILURES.invalidInput);
    if (repository === NOT_ALLOWED) return fail(FAILURES.notAllowed);

    let output: ToolOutput;
    try {
      output = await tool.run(input.data, { session, repository, log });
    } catch (error) {
      return fail(knownFailure(error) ?? FAILURES.internal);
    }
    const checked = tool.resultSchema.safeParse(output.data);
    if (!checked.success) return fail(FAILURES.invalidResult);
    if (resultJson(output.data).length > MAX_RESULT_CHARS) {
      return fail(FAILURES.tooLarge);
    }
    return {
      result: successResult(output.data),
      ...(output.costUsd === undefined ? {} : { costUsd: output.costUsd }),
    };
  }

  return {
    async call(name, args) {
      const log = logger.forCall();
      const started = now();
      const tool = tools.get(name);
      const repository = repositoryOf(args, allowedRepositories);

      let outcome: Awaited<ReturnType<typeof run>>;
      try {
        outcome = tool
          ? await run(tool, args, repository, log)
          : {
              result: errorResult(FAILURES.unknownTool),
              failure: FAILURES.unknownTool,
            };
      } catch {
        // Not expected: `run` catches the tool's errors. The record still has to be written.
        outcome = {
          result: errorResult(FAILURES.internal),
          failure: FAILURES.internal,
        };
      }

      const { result, failure, costUsd } = outcome;
      // The name of a tool is ours; the one a caller typed is `unknown`, never repeated.
      log[failure ? 'warn' : 'info']('tool.call.finished', {
        tool: tool?.name ?? 'unknown',
        repository,
        durationMs: Math.round(now() - started),
        // For an error, the size of the error that the caller gets.
        resultChars: result.content[0].text.length,
        outcome: failure ? 'error' : 'ok',
        ...(failure ? { errorCode: failure.code } : {}),
        ...(costUsd === undefined ? {} : { costUsd }),
      });
      return result;
    },
  };
}
