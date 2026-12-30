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

/** To look for the values that start inside one escape. */
const STEPS_PER_ESCAPE = 40;

/** To put a value in its group. */
const STEPS_PER_VALUE = 30;

/** To see if the part of a value before its unfinished escape is a new one, and to keep a new one. */
const STEPS_PER_UNFINISHED = 30;
const STEPS_PER_CUT = 250;

/** For each character of a text that is read and searched again. */
const STEPS_TO_SEARCH_AGAIN = 3;

/** To keep a place that was found, and to put it in order with those of the other searches. */
const STEPS_PER_PLACE = 5;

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
  if (!text.includes('\\'))
    return search(text, indexValues(text, inOrder, count));
  const read = readValues(text, inOrder, readLog(text), count);
  const index = indexValues(read.text, read.values, count);
  let found = search(read.text, index).map(read.toText);
  const inEscapes = searchInEscapes(text, read, index, count);
  const { unfinished, written } = read;
  if (inEscapes.length + unfinished.length + written.length === 0) return found;
  found = found.concat(inEscapes);
  // Each of these reads the whole text again.
  if (unfinished.length > 0) {
    count(
      STEPS_TO_SEARCH_AGAIN * text.length + STEPS_PER_VALUE * unfinished.length,
    );
    const plain = readValues(text, unfinished, readLog(text, false), count);
    const again = indexValues(plain.text, plain.values, count);
    found = found.concat(search(plain.text, again).map(plain.toText));
  }
  if (written.length > 0) {
    count(text.length + STEPS_PER_VALUE * written.length);
    found = found.concat(search(text, indexValues(text, written, count)));
  }
  count(STEPS_PER_PLACE * found.length);
  return found.sort((a, b) => a.start - b.start).reduce(join, []);
}

type Index = ReturnType<typeof indexValues>;

function search(text: string, { longestAt }: Index) {
  const found: Place[] = [];
  for (let start = 0; start <= text.length - MIN_VALUE_LENGTH; start++) {
    const value = longestAt(start);
    if (value === undefined) continue;
    const { kind } = value;
    join(found, { start, end: start + value.end - value.start, kind });
  }
  return found;
}

/** Adds a place, joined with the last ones that it overlaps. The first of them in the text gives the kind. */
function join(found: Place[], { start, end, kind }: Place): Place[] {
  for (;;) {
    const last = found.at(-1);
    if (!last || start >= last.end) break;
    if (last.start <= start) ({ start, kind } = last);
    end = Math.max(end, last.end);
    found.pop();
  }
  found.push({ start, end, kind });
  return found;
}

/** A copy at a position of the text, which counts the characters that it compares. */
function isCopy(
  text: string,
  value: number,
  length: number,
  position: number,
  count: Count,
): boolean {
  // The last character first, or a long run of one letter is compared at each of its letters.
  if (text[value + length - 1] !== text[position + length - 1]) return false;
  let same = 0;
  while (
    same < length &&
    text.charCodeAt(value + same) === text.charCodeAt(position + same)
  )
    same += 1;
  count(same / 2);
  return same === length;
}

/**
 * The copies that start or end inside an escape, because the text next to them makes one with a part of
 * them: DOMAIN\ubeef1234 for the value ubeef1234, or beef1234, and abcdefg\u37cafe for abcdefg\u37.
 * Many values can match at one escape, so their copies are joined at once, or they fill the memory.
 */
function searchInEscapes(
  text: string,
  { text: readText, values, cuts, startOf, endOf, toText }: Reading,
  { longestInEscape }: Index,
  count: Count,
): Place[] {
  const found: Place[] = [];
  const lengths = new Set(Array.from(cuts.keys(), ({ length }) => length));
  let after = 0;
  let at = values.length > 0 ? text.indexOf('\\u') : -1;
  for (; at !== -1; at = text.indexOf('\\u', at + 2)) {
    const escape = text.slice(at + 1, at + 6);
    if (!ESCAPE.test(escape)) continue;
    count(STEPS_PER_ESCAPE);
    while (startOf(after) < at + 6) after += 1;
    // An escaped backslash is no character of the text as it is read.
    const before = endOf(after - 1) === at + 6 ? after - 1 : after;
    for (const length of lengths) {
      const key = readText.slice(Math.max(0, before - length), before);
      for (const { start, end, tail, kind } of cuts.get(key) ?? []) {
        count(STEPS_TO_COMPARE);
        const from = before - (end - start);
        if (!escape.startsWith(tail)) continue;
        if (!isCopy(readText, start, end - start, from, count)) continue;
        const copy = toText({ start: from, end: before, kind });
        join(found, { ...copy, end: at + 1 + tail.length });
      }
    }
    // After the copies that end here, because these start later.
    for (const [from, value] of longestInEscape(escape, after).entries()) {
      if (!value) continue;
      const last = after + value.end - value.start - (ESCAPE_LENGTH - from) - 1;
      const { kind } = value;
      join(found, { start: at + 1 + from, end: endOf(last), kind });
    }
  }
  return found;
}

/** An escape without its backslash. */
const ESCAPE = /^u[\dA-Fa-f]{4}$/;
const ESCAPE_LENGTH = 'u0026'.length;
const OFFSETS = [0, 1, 2, 3, 4];
/** The end of a value that hex digits after it make an escape, as in abcdefg\u37 before cafe. */
const UNFINISHED = /\\(u[\dA-Fa-f]{0,3})$/;

/** A value that another escape can start in, or that an escape is in when its backslash comes back. */
const HAS_ESCAPE_DIGITS = /^[\da-f]|u(?:\\*[\da-f]){4}/i;

/** The part of a value before its unfinished escape, and that end without its backslash. */
type Cut = Place & { tail: string };
type Reading = ReturnType<typeof readValues>;

/**
 * The values as they are read, in the text as it is read. A search there also finds each copy that is
 * written like its value. Only a few need another one: those in `unfinished`, which end in a part of an
 * escape and can also start in one, and those in `written`, which are too short when they are read, or
 * start or end in a backslash. `cuts` has each value that ends in a part of an escape, by the last
 * characters before that part.
 */
function readValues(
  text: string,
  inOrder: readonly Place[],
  { text: readText, starts, hasEscapes }: ReturnType<typeof readLog>,
  count: Count,
) {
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
  const unfinished: Place[] = [];
  const cuts = new Map<string, Cut[]>();
  const seen = new Set<string>();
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
    if (!isLong || !isWhole) written.push(value);
    const one = text.slice(value.start, value.end);
    // Without escapes, no copy ends in one, and reading them as text changes nothing.
    const tail = hasEscapes && UNFINISHED.exec(one.slice(-5))?.[1];
    if (!tail) continue;
    count(STEPS_PER_UNFINISHED + one.length / 2);
    if (!isWhole || HAS_ESCAPE_DIGITS.test(one)) unfinished.push(value);
    if (!isLong) continue;
    const cut = value.end - tail.length - 1;
    while (endOf(end - 1) > cut) end -= 1;
    // Values that differ only in where their backslashes are have the same copies here.
    const asRead = `${readText.slice(start, end)}\\${tail}`;
    if (seen.has(asRead)) continue;
    count(STEPS_PER_CUT);
    seen.add(asRead);
    const key = readText.slice(Math.max(start, end - MIN_VALUE_LENGTH), end);
    const same = cuts.get(key);
    const place = { start, end, kind: value.kind, tail };
    if (same) same.push(place);
    else cuts.set(key, [place]);
  }
  const others = { written, unfinished, cuts };
  return { text: readText, values, ...others, startOf, endOf, toText };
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
  const hashAt = (position: number, hash = 0, from = codes) => {
    for (let at = position; at < position + MIN_VALUE_LENGTH; at++) {
      hash = Math.imul(hash ^ (from[at] ?? 0), 0x9e3779b1);
    }
    return hash ^ (hash >>> 15);
  };
  // Many values share their first 8 characters, such as sk_live_, so a long one counts by its first 16.
  const longHashAt = (position: number, hash = hashAt(position)) =>
    hashAt(position + MIN_VALUE_LENGTH, hash);
  const hashOf = ({ start, end }: Place) =>
    end - start < 2 * MIN_VALUE_LENGTH ? hashAt(start) : longHashAt(start);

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
  const isUsed = (hash: number) =>
    (~(used[(hash & (groups - 1)) >>> 5] ?? 0) & bitsOf(hash)) === 0;
  const longestOf = (hash: number, position: number) =>
    isUsed(hash) ? longestIn(hash & (groups - 1), position) : undefined;
  const longestAt = (position: number) => {
    const hash = hashAt(position);
    const long = longHashAt(position, hash);
    return longestOf(long, position) ?? longestOf(hash, position);
  };

  // The longest value that starts at each character of an escape and goes on at a position.
  const near = new Uint16Array(ESCAPE_LENGTH + 2 * MIN_VALUE_LENGTH);
  // Most escapes have no character that a value starts with, so they need no hash.
  const first = new Set(values.map(({ start }) => text[start]));
  const longestInEscape = (escape: string, position: number) => {
    const offsets = OFFSETS.filter((from) => first.has(escape[from]));
    if (offsets.length === 0) return [];
    for (let at = 0; at < near.length; at++) {
      const code = codes[position + at - ESCAPE_LENGTH] ?? 0;
      near[at] = at < ESCAPE_LENGTH ? escape.charCodeAt(at) : code;
    }
    return OFFSETS.map((from) => {
      const head = escape.slice(from);
      const hash = hashAt(from, 0, near);
      const long = hashAt(from + MIN_VALUE_LENGTH, hash, near);
      return (
        longestWith(long, head, position) ?? longestWith(hash, head, position)
      );
    });
  };
  const longestWith = (hash: number, head: string, position: number) => {
    if (!isUsed(hash)) return;
    const first = firsts[hash & (groups - 1)] ?? NONE;
    // The longest one comes last.
    for (let index = (ends[first] ?? 0) - 1; index >= first; index--) {
      count(STEPS_TO_COMPARE);
      // Most values of another hash end here, which is much faster than a slice.
      const start = starts[index] ?? 0;
      if (codes[start] !== head.charCodeAt(0)) continue;
      if (!text.startsWith(head, start)) continue;
      const rest = (lengths[index] ?? 0) - head.length;
      if (isCopy(text, start + head.length, rest, position, count))
        return sorted[index];
    }
    return;
  };
  return { longestAt, longestInEscape };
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
