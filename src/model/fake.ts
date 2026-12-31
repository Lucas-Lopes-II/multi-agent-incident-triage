import type {
  ModelCallError,
  ModelClient,
  ModelRequest,
  ModelUsage,
} from './client.ts';

/** One scripted call: the answer to return, or the error to throw. */
export type FakeReply =
  { answer: unknown; usage?: ModelUsage } | { error: ModelCallError | Error };

export type FakeModel = ModelClient & {
  /** Every request received, in order, so tests can check what would have been sent. */
  readonly requests: readonly ModelRequest[];
};

/** What a call costs unless the script says otherwise. Never 0, so a lost cost shows in tests. */
export const FAKE_USAGE: ModelUsage = {
  inputTokens: 1_000,
  outputTokens: 100,
  costUsd: 0.001,
};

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
      const { answer, usage = FAKE_USAGE } = reply;
      return Promise.resolve({ answer, usage });
    },
  };
}
