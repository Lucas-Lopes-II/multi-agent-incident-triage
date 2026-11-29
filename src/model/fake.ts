import type {
  ModelCallError,
  ModelClient,
  ModelRequest,
  ModelUsage,
} from './client.ts';

/** One scripted call: the answer to return, or the error to throw. */
export type FakeReply = { answer: unknown } | { error: ModelCallError };

export type FakeModel = ModelClient & {
  /** Every request received, in order, so tests can check what would have been sent. */
  readonly requests: readonly ModelRequest[];
};

const NO_USAGE: ModelUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

/** A model for tests. It replays a script, so tests never call the network or pay for a call. */
export function createFakeModel(script: readonly FakeReply[]): FakeModel {
  const replies = [...script];
  const requests: ModelRequest[] = [];

  return {
    model: 'fake',
    requests,
    explain(request) {
      requests.push(request);
      const reply = replies.shift();
      if (reply === undefined) {
        return Promise.reject(
          new Error(
            `The fake model has no reply left for call ${String(requests.length)}. Add one to the script.`,
          ),
        );
      }
      if ('error' in reply) {
        return Promise.reject(reply.error);
      }
      return Promise.resolve({ answer: reply.answer, usage: NO_USAGE });
    },
  };
}
