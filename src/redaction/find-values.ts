import type { SecretKind } from './patterns.ts';
import { readLog } from './read-escapes.ts';

/** A part of a text, up to `end`, which is not in it, and the kind of secret there. */
export type Place = { start: number; end: number; kind: SecretKind };

/** Shorter values are also common words of a log. */
const MIN_VALUE_LENGTH = 8;
/** As many code points, so an emoji counts once. */
export const EIGHT = /^.{8}/su;

/**
 * The most steps of a search. A step compares two characters, or goes from a value to a shorter one.
 * Few logs need more, such as a list of AWS key ids on each line. JWTs take about a fifth.
 */
const MAX_STEPS = 1e9;

/** Two values are far apart in memory, so to start comparing them takes as long as many steps. */
const STEPS_TO_COMPARE = 10;

/** To find what a value with a backslash is when it is read. */
const STEPS_TO_READ = 10;

/** To put a value in its group. */
const STEPS_PER_VALUE = 30;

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
  count(STEPS_PER_VALUE * values.length);
  // Two patterns can find the same place, such as a token in a list. It counts once in the search.
  const inOrder = values
    .toSorted((a, b) => a.start - b.start || b.end - a.end)
    .filter(
      ({ start, end }, at, all) =>
        start !== all[at - 1]?.start || end !== all[at - 1]?.end,
    );
  if (!text.includes('\\')) return search(text, inOrder, count);
  const { read, written, toText } = readValues(text, inOrder, count);
  const found = search(read.text, read.values, count).map(toText);
  if (written.length === 0) return found;
  // It reads the whole text again.
  count(text.length + STEPS_PER_VALUE * written.length);
  const all = found.concat(search(text, written, count));
  return all.sort((a, b) => a.start - b.start).reduce(join, []);
}

function search(text: string, values: readonly Place[], count: Count) {
  const longestValueAt = indexValues(text, values, count);
  const found: Place[] = [];
  for (let start = 0; start <= text.length - MIN_VALUE_LENGTH; start++) {
    const value = longestValueAt(start);
    if (value === undefined) continue;
    const { kind } = value;
    join(found, { start, end: start + value.end - value.start, kind });
  }
  return found;
}

/** Adds the next place, or makes the last one longer when they overlap. */
function join(found: Place[], place: Place): Place[] {
  const last = found.at(-1);
  if (last && place.start < last.end) last.end = Math.max(last.end, place.end);
  else found.push(place);
  return found;
}

/**
 * Values this long have half of the groups for themselves. One whose end is unclear can go on over
 * most of a log and start with a short one, and a group with both is slow at each copy of that one.
 */
const VERY_LONG = 1_000;

/** The start of a value that a backslash before it makes an escape, as in DOMAIN\ubeef1234. */
const PART_OF_ESCAPE = /^u[\dA-Fa-f]{4}/;

/**
 * The values as they are read, in the text as it is read. A search there also finds each copy that is
 * written like its value. Only a few, in `written`, need a search of the text as it is: one that is too
 * short when it is read, starts or ends in a backslash, or can be a part of an escape.
 */
function readValues(text: string, inOrder: readonly Place[], count: Count) {
  const { text: readText, starts } = readLog(text);
  const startOf = (at: number) => starts[at] ?? text.length;
  // Only an escape starts at a backslash. indexOf is fast on a long run of them.
  const endOf = (at: number) => {
    const from = startOf(at);
    if (text[from] !== '\\') return from + 1;
    return text.indexOf('u', from) + 'u0026'.length;
  };
  const toText = ({ start, end, kind }: Place): Place => {
    let from = startOf(start);
    // The backslash of an escape such as \" is a part of it.
    if (/["'/]/.test(text.charAt(from)))
      while (text[from - 1] === '\\') from -= 1;
    return { start: from, end: endOf(end - 1), kind };
  };
  const values: Place[] = [];
  const written: Place[] = [];
  let start = 0;
  for (const value of inOrder) {
    while (startOf(start) < value.start) start += 1;
    let end = start + value.end - value.start;
    let [isWhole, isLong] = [true, true];
    // Without a backslash, it has the same length when it is read.
    if (startOf(start) !== value.start || endOf(end - 1) !== value.end) {
      count(STEPS_TO_READ);
      // Each escape makes it shorter.
      for (; end > start && endOf(end - 1) > value.end; end -= 1) count(1);
      const place = toText({ ...value, start, end });
      isWhole = place.start === value.start && place.end === value.end;
      isLong = EIGHT.test(readText.slice(start, end));
    }
    if (isLong) values.push({ start, end, kind: value.kind });
    const first = text.slice(value.start, value.start + 5);
    if (!isLong || !isWhole || PART_OF_ESCAPE.test(first)) written.push(value);
  }
  return { read: { text: readText, values }, written, toText };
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
  const groups = 2 ** Math.ceil(Math.log2(8 * values.length + 1));
  const hashAt = (position: number, hash = 0) => {
    for (let at = position; at < position + MIN_VALUE_LENGTH; at++) {
      hash = Math.imul(hash ^ (codes[at] ?? 0), 0x9e3779b1);
    }
    return hash ^ (hash >>> 15);
  };
  // Many values share their first 8 characters, such as sk_live_, so a long one counts by its first 16.
  const longHashAt = (position: number, hash = hashAt(position)) =>
    hashAt(position + MIN_VALUE_LENGTH, hash);
  const half = groups / 2;
  const hashOf = ({ start, end }: Place) => {
    const isLong = end - start >= 2 * MIN_VALUE_LENGTH;
    const hash = isLong ? longHashAt(start) : hashAt(start);
    return end - start < VERY_LONG ? hash & ~half : hash | half;
  };

  // The number of the first value of each group and, for each value, of the next one in its group.
  const firsts = new Int32Array(groups).fill(NONE);
  // Two bits for each hash that a value has. Most positions have none, and this small table says so.
  const used = new Int32Array(groups / 32 + 1);
  const bitsOf = (hash: number) => (1 << hash) | (1 << (hash >>> 27));
  const nexts = new Int32Array(values.length);
  for (let number = values.length - 1; number >= 0; number--) {
    const value = values[number];
    if (!value) continue;
    const hash = hashOf(value);
    const group = hash & (groups - 1);
    nexts[number] = firsts[group] ?? NONE;
    firsts[group] = number;
    used[group >>> 5] = (used[group >>> 5] ?? 0) | bitsOf(hash);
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
  for (const [number, one] of values.entries()) {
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
    firsts[hashOf(one) & (groups - 1)] = first;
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

  const longestIn = (group: number, position: number): Place | undefined => {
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
      count(STEPS_TO_COMPARE + (same - known) / 2);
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
  const longestOf = (hash: number, position: number) => {
    const group = hash & (groups - 1);
    const isUsed = (~(used[group >>> 5] ?? 0) & bitsOf(hash)) === 0;
    return isUsed ? longestIn(group, position) : undefined;
  };
  return (position: number) => {
    const hash = hashAt(position);
    const long = longHashAt(position, hash);
    return (
      longestOf(long | half, position) ??
      longestOf(long & ~half, position) ??
      longestOf(hash & ~half, position)
    );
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
