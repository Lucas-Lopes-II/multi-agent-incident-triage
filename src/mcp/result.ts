/** FR-009: the version of the format that every result and error carries. */
export const FORMAT_VERSION = 1;

/** What the gate answers: the same JSON as data and as text, so that older clients can read it too. */
export type ToolResult = {
  content: [{ type: 'text'; text: string }];
  structuredContent: Record<string, unknown>;
  isError?: true;
};

export type ToolFailure = {
  code: string;
  /** Written by us: it says what to do, and never repeats outside text, a URL or the caller's input. */
  message: string;
  retryAfterSeconds?: number | undefined;
};

/** The JSON of a result, counted once whichever form carries it (NFR-003). */
export function resultJson(data: Record<string, unknown>): string {
  return JSON.stringify(data);
}

export function successResult(data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: resultJson(data) }],
    structuredContent: data,
  };
}

/** FR-010: an error is a result too, so the server keeps running and the model can read what to do. */
export function errorResult(failure: ToolFailure): ToolResult {
  const error = {
    code: failure.code,
    message: failure.message,
    ...(failure.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: failure.retryAfterSeconds }),
  };
  return {
    ...successResult({ formatVersion: FORMAT_VERSION, error }),
    isError: true,
  };
}

/** An outcome that a tool expects, such as a job that is still running. The gate shows its message as written. */
export class ToolError extends Error {
  readonly failure: string;
  readonly retryAfterSeconds: number | undefined;

  constructor(failure: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'ToolError';
    this.failure = failure;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
