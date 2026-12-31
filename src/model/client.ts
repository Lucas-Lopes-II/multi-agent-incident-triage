/** What the explainer sends to a model. The preview prints it exactly as it is (FR-012). */
export type ModelRequest = {
  /** The instructions: the text of the versioned prompt file. */
  system: string;
  /** The redacted log inside `<log>` tags, with the facts the code knows about it. */
  user: string;
};

export type ModelUsage = {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

export type ModelReply = {
  /** Untrusted until the pipeline checks it against the answer schema. */
  answer: unknown;
  usage: ModelUsage;
};

/** Everything the pipeline needs from a model, so tests can use a fake instead of the API. */
export type ModelClient = {
  /** The model's id, for the logs. */
  readonly model: string;
  explain(request: ModelRequest): Promise<ModelReply>;
};

export type ModelCallProblem = 'timeout' | 'refusal' | 'cut-off' | 'api-error';

export type ModelCallErrorOptions = {
  /** Whether another try could work: after a timeout it could, with a rejected API key it can't. */
  retryable: boolean;
  /** Set when the API answered, as with a refusal: those calls are billed and logged too. */
  usage?: ModelUsage;
  /** The raw `retry-after` header of a failed answer, in seconds. The pipeline reads it. */
  retryAfter?: string;
  /** The raw `x-should-retry` header of a failed answer. The pipeline reads it. */
  shouldRetry?: string;
  cause?: unknown;
};

/** A model call that ended without an answer to check. */
export class ModelCallError extends Error {
  readonly problem: ModelCallProblem;
  readonly retryable: boolean;
  readonly usage: ModelUsage | undefined;
  readonly retryAfter: string | undefined;
  readonly shouldRetry: string | undefined;

  constructor(
    problem: ModelCallProblem,
    message: string,
    { retryable, usage, retryAfter, shouldRetry, cause }: ModelCallErrorOptions,
  ) {
    super(message, { cause });
    this.name = 'ModelCallError';
    this.problem = problem;
    this.retryable = retryable;
    this.usage = usage;
    this.retryAfter = retryAfter;
    this.shouldRetry = shouldRetry;
  }
}
