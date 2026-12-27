import type { z } from 'zod';
import { GithubRequestError } from '../github/client.ts';
import { MAX_RESULT_CHARS } from '../job-log/page.ts';
import { JobLogError } from '../job-log/load.ts';
import { findAllowedRepository } from '../github/repositories.ts';
import type { CallLogger, ServerLogger } from '../logging/logger.ts';
import {
  errorResult,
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
  /** Adds a cost that the call paid to its record, as soon as it is paid (GR-007). */
  addCost: (costUsd: number) => void;
};

export type Tool = {
  name: string;
  /** Every record of this tool has a cost, 0 when it paid nothing (GR-007). */
  recordsCost?: boolean;
  /** The schema that the client sees and the one that is checked are this same object. */
  inputSchema: z.ZodType<{ repository: string }>;
  resultSchema: z.ZodType<Record<string, unknown>>;
  /** Its result is checked against `resultSchema`, and against the size limit. */
  run(input: unknown, context: ToolContext): Promise<Record<string, unknown>>;
};

type ToolDefinition<Schema extends z.ZodType<{ repository: string }>> = Omit<
  Tool,
  'inputSchema' | 'run'
> & {
  inputSchema: Schema;
  run(
    input: z.output<Schema>,
    context: ToolContext,
  ): Promise<Record<string, unknown>>;
};

/**
 * Gives a tool's `run` the type of its own schema. The gate passes only what that schema
 * accepted, so the tool never checks its input again (a second check would hide a gate that
 * lets raw arguments through).
 */
export function defineTool<Schema extends z.ZodType<{ repository: string }>>(
  tool: ToolDefinition<Schema>,
): Tool {
  return {
    ...tool,
    // Safe because `run` is only called with `inputSchema`'s own output (see `createGate`).
    run: (input, context) => tool.run(input as z.output<Schema>, context),
  };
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
    // No advice: a log can ask for another repository, and our words must not back it (GR-002).
    message:
      'This repository is not on the list that this server may read. Only the person who runs the server can change that list.',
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
  // Every later record fails the same way, so trying again can't help (GR-007).
  unrecorded: {
    code: 'internal-error',
    message:
      "The server could not record this call, so it is not answered. Trying again will not help: restart the server, and check that its client reads the server's error output.",
  },
} satisfies Record<string, ToolFailure>;

/**
 * Errors that carry a code and a message that we wrote. A new `failure` value needs no change
 * here: the code and the message come from the error itself, so none can lose its message.
 */
function knownFailure(error: unknown): ToolFailure | undefined {
  if (error instanceof ToolError) {
    // Field by field, so nothing else that the object holds reaches the caller.
    const { code, message, retryAfterSeconds } = error.failure;
    return { code, message, retryAfterSeconds };
  }
  if (error instanceof GithubRequestError || error instanceof JobLogError) {
    return {
      code: error.failure,
      message: error.message,
      retryAfterSeconds:
        error instanceof JobLogError ? undefined : error.retryAfterSeconds,
    };
  }
  return undefined;
}

// What the name of an error class looks like. Any code can set the name of its error, so
// another text could come from outside, and the record must not hold it (GR-007).
const ERROR_NAME = /^[A-Za-z_$]{0,60}Error$/;

/** The name that the record gives to an unexpected error. Its message can hold a link or a secret. */
function recordedName(error: unknown): string {
  try {
    const name: unknown = error instanceof Error ? error.name : undefined;
    if (typeof name === 'string' && ERROR_NAME.test(name)) return name;
  } catch {
    // Reading a name can run code of the error, and this call still needs its record.
  }
  return 'unknown';
}

/** The allowed repository (the only one a tool may get), and the word that the record uses. */
function lookupRepository(
  args: unknown,
  allowed: readonly string[],
): { allowed: string | undefined; recorded: string } {
  const raw =
    typeof args === 'object' && args !== null && 'repository' in args
      ? args.repository
      : undefined;
  if (typeof raw !== 'string') {
    return { allowed: undefined, recorded: NO_REPOSITORY };
  }
  const found = findAllowedRepository(allowed, raw);
  return { allowed: found, recorded: found ?? NOT_ALLOWED };
}

/**
 * The one path of every call (plan: "The gate"): check the input, look the repository up, run
 * the tool, check the result, and write the record. Every error of the tool becomes an error
 * result with its record, and the record never holds what the caller typed. When the logger
 * throws, as on a full disk, the caller gets an error, even if the tool worked.
 */
export function createGate(options: GateOptions): Gate {
  const { session, logger, allowedRepositories } = options;
  const now = options.now ?? (() => performance.now());
  const tools = new Map(options.tools.map((tool) => [tool.name, tool]));

  /** Throws only a failure of the tool, or anything unexpected: `call` turns both into an error. */
  async function run(
    tool: Tool,
    args: unknown,
    repository: string | undefined,
    context: Pick<ToolContext, 'log' | 'addCost'>,
  ): Promise<ToolResult> {
    const input = tool.inputSchema.safeParse(args);
    if (!input.success) return errorResult(FAILURES.invalidInput);
    if (repository === undefined) return errorResult(FAILURES.notAllowed);

    const data = await tool.run(input.data, {
      session,
      repository,
      ...context,
    });
    // The schema's own copy goes out, not the tool's object: a schema drops the fields it
    // doesn't know, so nothing outside the format reaches the caller (FR-009).
    const checked = tool.resultSchema.safeParse(data);
    if (!checked.success) return errorResult(FAILURES.invalidResult);
    const result = successResult(checked.data);
    return result.content[0].text.length > MAX_RESULT_CHARS
      ? errorResult(FAILURES.tooLarge)
      : result;
  }

  return {
    async call(name, args) {
      const log = logger.forCall();
      const started = now();
      const tool = tools.get(name);
      const repository = lookupRepository(args, allowedRepositories);
      let costUsd = tool?.recordsCost ? 0 : undefined;
      const addCost = (paid: number) => {
        costUsd = (costUsd ?? 0) + paid;
      };

      let result: ToolResult;
      let unexpected: string | undefined;
      try {
        result = tool
          ? await run(tool, args, repository.allowed, { log, addCost })
          : errorResult(FAILURES.unknownTool);
      } catch (error) {
        const known = knownFailure(error);
        if (!known) unexpected = recordedName(error);
        result = errorResult(known ?? FAILURES.internal);
      }

      const failure = result.isError
        ? (result.structuredContent as { error: ToolFailure }).error
        : undefined;
      try {
        // The name of a tool is ours; the one a caller typed is `unknown`, never repeated.
        log.record(failure ? 'warn' : 'info', 'tool.call.finished', {
          tool: tool?.name ?? 'unknown',
          repository: repository.recorded,
          durationMs: Math.round(now() - started),
          // For an error, the size of the error that the caller gets.
          resultChars: result.content[0].text.length,
          outcome: failure ? 'error' : 'ok',
          ...(failure ? { errorCode: failure.code } : {}),
          ...(costUsd === undefined ? {} : { costUsd }),
          ...(unexpected ? { error: unexpected } : {}),
        });
      } catch {
        // A call without its record must not look like a good one (GR-007), and the server
        // keeps running (FR-010): the caller gets the fixed error, not the system's message.
        return errorResult(FAILURES.unrecorded);
      }
      return result;
    },
  };
}
