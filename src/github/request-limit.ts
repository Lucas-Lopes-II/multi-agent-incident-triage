// Our own limit on requests to GitHub (NFR-004): at most `limit` in any window of `windowMs`.
// It is a sliding window, so a burst at the end of one minute and another at the start of the
// next cannot both pass. It keeps only the times of the requests that still count.

export const REQUESTS_PER_MINUTE = 60;
const WINDOW_MS = 60_000;

export const monotonicClock = (): number => performance.now();

export interface RequestLimit {
  /**
   * Counts one request that is about to be sent. Returns nothing when it may go. When it may
   * not, returns the whole seconds (at least 1) until there is room for `mostRequests`, the most
   * that its call can send, so that the same call can run then. A refused request is not counted.
   */
  take(mostRequests?: number): number | undefined;
}

/**
 * `clock` must never go back, so a session uses `monotonicClock`: unlike `Date.now`, a change of
 * the computer's clock cannot move it.
 */
export function createRequestLimit(
  clock: () => number,
  limit: number = REQUESTS_PER_MINUTE,
  windowMs: number = WINDOW_MS,
): RequestLimit {
  // Oldest first, never more than `limit` entries.
  const sent: number[] = [];
  let latest = -Infinity;

  return {
    take(mostRequests = 1) {
      // A clock that goes back must not make old requests look newer than they are, or let
      // the window reopen: time only moves forward here.
      latest = Math.max(latest, clock());
      // A request that is exactly `windowMs` old is out of the window. The same sum is used for
      // the wait below, so a request that stays always leaves a wait of at least 1 second.
      while (sent[0] !== undefined && sent[0] + windowMs <= latest)
        sent.shift();

      if (sent.length >= limit) {
        // The window is full, so there is room for `mostRequests` when that many have left it. A
        // call that needs more than the whole window waits until it is empty.
        const lastToLeave = sent[mostRequests - 1] ?? latest;
        return Math.ceil((lastToLeave + windowMs - latest) / 1000);
      }
      sent.push(latest);
      return undefined;
    },
  };
}
