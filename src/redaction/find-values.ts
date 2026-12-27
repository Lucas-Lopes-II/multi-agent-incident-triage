import type { SecretKind } from './patterns.ts';

/** A part of a text, up to `end`, which is not in it, and the kind of secret there. */
export type Place = { start: number; end: number; kind: SecretKind };

/** Shorter values are also common words of a log. */
const MIN_VALUE_LENGTH = 8;

/**
 * The most steps of a search. A step compares one character, or goes from a value to a shorter one.
 * Only a log written to be slow needs more: 50 MB of different 133-character JWTs take two thirds.
 */
const MAX_STEPS = 1e9;

/** Two values are far apart in memory, so to start comparing them takes as long as many steps. */
const STEPS_TO_COMPARE = 10;

export type Count = (steps: number) => void;

const NONE = -1;
const DONE = -2;

/**
 * Finds every copy of the values in the text. A value is given by a place where it is. The places
 * found cover every character of every copy: those that overlap are joined, and each has the kind
 * that its first value has where that value comes first in the text.
 *
 * It throws at its limit of work and for a value that is too short, because an answer without some
 * of the values would show them.
 */
export function findValues(
  text: string,
  values: readonly Place[],
  count = countTo(),
): Place[] {
  if (values.some(({ start, end }) => end - start < MIN_VALUE_LENGTH)) {
    throw new Error('A hidden value is too short to be searched.');
  }
  const inOrder = values.toSorted((a, b) => a.start - b.start);
  const longestValueAt = indexValues(text, inOrder, count);
  const found: Place[] = [];
  for (let start = 0; start <= text.length - MIN_VALUE_LENGTH; start++) {
    const value = longestValueAt(start);
    if (value === undefined) continue;
    const end = start + value.end - value.start;
    const last = found.at(-1);
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else found.push({ start, end, kind: value.kind });
  }
  return found;
}

/** Counts the work on one log, and throws at the limit. */
export function countTo(maxSteps = MAX_STEPS): Count {
  let steps = 0;
  return (added) => {
    steps += added;
    if (steps > maxSteps) {
      throw new Error('The search for hidden values reached its limit.');
    }
  };
}

/**
 * Puts the values in groups by a hash of their first characters, and each group in alphabetical
 * order. At a position, a few comparisons find the last value of its group that is not after the
 * text there. The longest value there is that one, or one that it starts with.
 */
function indexValues(text: string, values: readonly Place[], count: Count) {
  // Numbers are much faster to compare than the characters of a string.
  const codes = new Uint16Array(text.length);
  for (let at = 0; at < codes.length; at++) codes[at] = text.charCodeAt(at);
  const groups = 2 ** Math.ceil(Math.log2(4 * values.length + 1));
  const groupAt = (position: number) => {
    let hash = 0;
    for (let at = position; at < position + MIN_VALUE_LENGTH; at++) {
      hash = Math.imul(hash ^ (codes[at] ?? 0), 0x9e3779b1);
    }
    return (hash ^ (hash >>> 15)) & (groups - 1);
  };

  // The number of the first value of each group and, for each value, of the next one in its group.
  const firsts = new Int32Array(groups).fill(NONE);
  const nexts = new Int32Array(values.length);
  for (let number = values.length - 1; number >= 0; number--) {
    const group = groupAt(values[number]?.start ?? 0);
    nexts[number] = firsts[group] ?? NONE;
    firsts[group] = number;
  }

  // One sorted group after the other. For each value: where it is, and the longest other value that
  // it starts with. From here on, `firsts` counts in this order.
  // The groups follow the text, because values that are near each other in memory are faster to read.
  const sorted: Place[] = [];
  const starts = new Int32Array(values.length);
  const lengths = new Int32Array(values.length);
  const shorter = new Int32Array(values.length);
  // For the first value of a group: where the group ends, and how many start with no other value.
  const ends = new Int32Array(values.length);
  const roots = new Int32Array(values.length);
  for (const [number, { start }] of values.entries()) {
    if (nexts[number] === DONE) continue;
    const members: Place[] = [];
    for (let next = number; next !== NONE;) {
      const value = values[next];
      if (value) members.push(value);
      const after = nexts[next] ?? NONE;
      nexts[next] = DONE;
      next = after;
    }
    const first = sorted.length;
    firsts[groupAt(start)] = first;
    let before = NONE;
    for (const value of sortValues(text, members, count)) {
      while (before !== NONE) {
        const start = starts[before] ?? 0;
        const other = text.slice(start, start + (lengths[before] ?? 0));
        if (text.startsWith(other, value.start)) break;
        before = shorter[before] ?? NONE;
      }
      if (before === NONE) roots[first] = (roots[first] ?? 0) + 1;
      const index = sorted.push(value) - 1;
      starts[index] = value.start;
      lengths[index] = value.end - value.start;
      shorter[index] = before;
      before = index;
    }
    ends[first] = sorted.length;
  }

  return (position: number): Place | undefined => {
    const group = groupAt(position);
    let low = firsts[group] ?? NONE;
    if (low === NONE) return;
    if (roots[low] === 1) {
      // All start with the first one.
      // The last character first, or a long run of one letter is compared at each of its letters.
      const last = (lengths[low] ?? 0) - 1;
      if (codes[position + last] !== codes[(starts[low] ?? 0) + last]) return;
    }
    let high = ends[low] ?? 0;
    let best = NONE;
    let bestSame = 0;
    let highSame = 0;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const start = starts[middle] ?? 0;
      const length = lengths[middle] ?? 0;
      // Both values around it start like the text up to here, so it does too.
      const known = Math.min(bestSame, highSame);
      let same = known;
      while (same < length && codes[start + same] === codes[position + same])
        same += 1;
      count(STEPS_TO_COMPARE + same - known);
      // A value that goes on after the end of the text comes after it.
      const next = codes[position + same] ?? NONE;
      if (same === length || (codes[start + same] ?? 0) < next) {
        best = middle;
        bestSame = same;
        low = middle + 1;
      } else {
        high = middle;
        highSame = same;
      }
    }
    while (best !== NONE && (lengths[best] ?? 0) > bestSame) {
      count(1);
      best = shorter[best] ?? NONE;
    }
    return sorted[best];
  };
}

/** The different values in alphabetical order. Of equal ones, it keeps the first. */
function sortValues(text: string, values: readonly Place[], count: Count) {
  const [long, short] = values;
  if (!long || !short) return values;
  // Most groups have only the two forms of one value, the longer one first.
  const areForms = long.start === short.start && long.end > short.end;
  if (values.length === 2 && areForms) return [short, long];
  return values
    .map((value) => ({ value, part: text.slice(value.start, value.end) }))
    .sort((a, b) => {
      count(STEPS_TO_COMPARE);
      return a.part < b.part ? -1 : a.part > b.part ? 1 : 0;
    })
    .filter(({ part }, index, all) => part !== all[index - 1]?.part)
    .map(({ value }) => value);
}
