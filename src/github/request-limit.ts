// Our own limit on requests to GitHub (NFR-004): at most `limit` in any window of `windowMs`.
// It is a sliding window, so a burst at the end of one minute and another at the start of the
// next cannot both pass. It keeps only the times of the requests that still count.

export const REQUESTS_PER_MINUTE = 60;
const WINDOW_MS = 60_000;

export const monotonicClock = (): number => performance.now();

export interface RequestLimit {
  /**
   * Counts one request that is about to be sent. Returns nothing when it may go, or the
   * whole seconds to wait (at least 1) when it may not. A refused request is not counted.
   */
  take(): number | undefined;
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
    take() {
      // A clock that goes back must not make old requests look newer than they are, or let
      // the window reopen: time only moves forward here.
      latest = Math.max(latest, clock());
      // A request that is exactly `windowMs` old is out of the window. The same sum is used for
      // the wait below, so a request that stays always leaves a wait of at least 1 second.
      while (sent[0] !== undefined && sent[0] + windowMs <= latest)
        sent.shift();

      const oldest = sent[0];
      if (oldest !== undefined && sent.length >= limit) {
        // The oldest request leaves the window at `oldest + windowMs`, and then one may go.
        return Math.ceil((oldest + windowMs - latest) / 1000);
      }
      sent.push(latest);
      return undefined;
    },
  };
}
