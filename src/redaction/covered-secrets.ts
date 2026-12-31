import type { Count, Place } from './find-values.ts';
import { type HiddenPlace, INSIDE, MAX_PASSWORD } from './hidden-values.ts';
import {
  AFTER_CLOSING,
  nextSecret,
  NO_VALUE,
  QUOTE,
  type SecretKind,
} from './patterns.ts';

type Secret = NonNullable<ReturnType<typeof nextSecret>>;

/** More than what can be between the name of a secret and the start of its value. */
const MAX_TO_VALUE = 160;
/** The same with the value, for a secret inside a long one that was found here. */
const MAX_INSIDE = 400;
/** How far before the end of a hidden text a name can be, when the end is inside its long value. */
const MAX_BEFORE = 2_000;

/** What each search costs in the limit of work, and each character that all these patterns read. */
const STEPS_PER_SEARCH = 150;
const STEPS_PER_CHARACTER = 7;
/** For each character that one of them has read already. */
const STEPS_TO_READ_AGAIN = 5;

/** The same patterns, each with a copy that looks only where it is asked to. */
const PATTERNS = INSIDE.map(({ kind, regex }) => {
  return { kind, regex, here: new RegExp(regex, 'iy') };
});
/** Without these in a text, it has no secret of their kind. */
const SIGNS: Partial<Record<SecretKind, RegExp>> = {
  'authorization-header': /authorization/i,
  'url-password': /@/,
};
/** Such as undefined, "undefined" or null, before the next field too. It often explains the failure. */
const SAYS_NO_VALUE = new RegExp(
  String.raw`^(?<open>(?:${QUOTE})?)${NO_VALUE}\k<open>(?=[\s,;&)\]}]|\\+[nrt]|$)`,
  'i',
);
const CLOSING = new RegExp(
  String.raw`(?:["']|\\u002[27])(?=${AFTER_CLOSING.source})`,
  'i',
);

/**
 * The secrets whose name is in the hidden text of another one and whose value goes on after it, as in
 * API_KEY="value:" DB_PASSWORD="#other". `markers` are the hidden texts, in order, and `places` the
 * secrets in them. The search needs the original text, because a marker can stand for the quote that
 * closes a value. `hidden` goes from the marker of each of these secrets to the end of its value.
 */
export function coveredSecrets(
  text: string,
  places: readonly HiddenPlace[],
  markers: readonly Place[],
  count: Count,
): { covered: HiddenPlace[]; hidden: Place[] } {
  // The first marker that ends there or later.
  const markerAt = (position: number) => {
    let [low, high] = [0, markers.length];
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((markers[middle]?.end ?? 0) < position) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  // Where the secret of a marker can end first. Most can't end sooner, and a log can have millions.
  const firstEnds = new Int32Array(markers.length);
  for (const place of places) {
    const first = firstEndOf(text, place);
    if (first < place.end) firstEnds[markerAt(place.end)] = first;
  }
  // Only when they are needed, for the same reason. A start is quicker to look for, and most are new.
  let starts: Set<number> | undefined;
  let known: Set<number> | undefined;
  const keyOf = ({ start, end }: Place) => start * (text.length + 1) + end;
  const isKnown = (place: Place) => {
    starts ??= new Set(places.map(({ start }) => start));
    if (!starts.has(place.start)) return false;
    known ??= new Set(places.map(keyOf));
    return known.has(keyOf(place));
  };
  const covered: HiddenPlace[] = [];
  const hidden: Place[] = [];
  // The markers inside a secret that was found here are hidden with it. One that is too long for
  // `valuesOf` to look inside has other secrets, which are looked for.
  let reached = 0;
  let longReached = 0;
  for (const [index, { end }] of markers.entries()) {
    let from = firstEnds[index];
    const isInside = end <= reached;
    if (!from || (isInside && end > longReached)) continue;
    let until = end;
    while (from < until) {
      const next = secretOver(text, from, until, isInside, count);
      if (!next) break;
      // One that a pattern found counts once.
      if (!isKnown(next)) covered.push(next);
      hidden.push({ start: until - 1, end: next.end, kind: next.kind });
      from = firstEndOf(text, next);
      if (next.end - next.start > MAX_PASSWORD) longReached = next.end;
      until = next.end;
      // Each one in a long secret would go on over all those that follow it.
      if (isInside) break;
    }
    reached = Math.max(reached, until);
  }
  return { covered, hidden };
}

/**
 * Where the value of a secret can end first: after any quote that can close it, or at its end. One
 * without an opening quote ends before the next field already, and a log can have millions of them.
 */
function firstEndOf(
  text: string,
  { start, end, quote }: Pick<HiddenPlace, 'start' | 'end' | 'quote'>,
): number {
  const closing = quote ? CLOSING.exec(text.slice(start, end)) : null;
  return closing ? start + closing.index + closing[0].length : end;
}

/** The first secret whose name is in this part of the text and whose value ends after it. */
function secretOver(
  text: string,
  start: number,
  until: number,
  isInside: boolean,
  count: Count,
): HiddenPlace | undefined {
  // A line can be the whole log.
  const from = Math.max(start, until - MAX_BEFORE);
  const rest = text.slice(from);
  // No secret goes on after a line break, and the next line costs time.
  const length = until - from + (isInside ? MAX_INSIDE : MAX_TO_VALUE);
  const near = rest.slice(0, length).replace(/[\r\n][^]*/, '');
  count(STEPS_PER_SEARCH + STEPS_PER_CHARACTER * near.length);
  const over: { found: Secret; kind: SecretKind; here: RegExp }[] = [];
  // The values that a quote closes here. When no quote can close such a value sooner, this one closes
  // all that starts after it too, such as an open quote in it.
  const closed = new Set<number>();
  let closedFrom = Infinity;
  for (const { kind, regex, here } of PATTERNS) {
    if (SIGNS[kind]?.test(near) === false) continue;
    regex.lastIndex = 0;
    let found = nextSecret(regex, near);
    while (
      found &&
      (from + found.end <= until || SAYS_NO_VALUE.test(near.slice(found.start)))
    ) {
      if (found.quote && from + found.end === until) {
        closed.add(found.start);
        if (firstEndOf(near, found) === found.end)
          closedFrom = Math.min(closedFrom, found.start);
      }
      count(STEPS_TO_READ_AGAIN * (found.end - found.start));
      regex.lastIndex = found.start;
      found = nextSecret(regex, near);
    }
    if (found && from + found.index < until) over.push({ found, kind, here });
  }
  over.sort((a, b) => a.found.index - b.found.index);
  for (const { found, kind, here } of over) {
    if (found.start >= closedFrom || closed.has(found.start)) continue;
    // One without quotes ends where the value around it does.
    if (!found.quote && found.start > Math.min(...closed)) continue;
    // To read it again takes time, and what follows a secret can only change its end near the cut.
    const isCut = found.end + MAX_TO_VALUE / 2 >= length;
    // Quotes that never close all go on up to the same place.
    if (isCut && isInside) return;
    here.lastIndex = found.index;
    const whole = isCut ? nextSecret(here, rest) : found;
    if (!whole) continue;
    if (isCut) count(STEPS_TO_READ_AGAIN * (whole.end - whole.start));
    const { quote, isOwn } = whole;
    const place = { start: from + whole.start, end: from + whole.end, kind };
    return { ...place, quote, isOwn, isCovered: true };
  }
}
