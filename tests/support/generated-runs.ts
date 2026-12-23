// For tests over generated data: seeded random numbers, and the fair cut of `list_failed_runs`.

/** The same numbers on every run of the tests, so that a failure can be repeated. */
export function seededRandom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
  };
}

/** The counts kept after `cut` jobs: each from the run that keeps the most, the oldest on a tie. */
export function fairCut(full: number[], cut: number) {
  const kept = [...full];
  for (let n = 0; n < cut; n++) {
    const most = kept.lastIndexOf(Math.max(...kept));
    kept[most] = (kept[most] ?? 0) - 1;
  }
  return kept;
}
