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

/** A tool's own failure, such as a limit: the gate answers with its code and message. */
export class ToolError extends Error {
  readonly failure: ToolFailure;

  constructor(failure: ToolFailure) {
    super(failure.message);
    this.name = 'ToolError';
    this.failure = failure;
  }
}

export function successResult(data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

/** FR-010: an error is a result too, so the server keeps running and the model can read what to do. */
export function errorResult(failure: ToolFailure): ToolResult {
  return {
    ...successResult({ formatVersion: FORMAT_VERSION, error: failure }),
    isError: true,
  };
}
