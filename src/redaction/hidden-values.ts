import type { Count, Place } from './find-values.ts';
import { NO_VALUE, QUOTE } from './patterns.ts';

/** A place that a pattern hid, and whether a quote opened before the value. */
export type HiddenPlace = Place & { quoted: boolean };

/** What each form costs in the limit of work, because it takes time and memory before the search. */
const STEPS_PER_FORM = 100;

/** Shorter values are also common words of a log, so they stay hidden only where a pattern finds them. */
const MIN_LENGTH = 8;
const EIGHT = /^.{8}/su;

const OPENING_QUOTE = `(?:[$b]?${QUOTE})?`;
const FIRST_QUOTE = new RegExp(`^${OPENING_QUOTE}`, 'i');
// No repeat without a limit here or in SIMPLE_VALUE: over megabytes, that fills V8's stack.
const BEFORE_VALUE = new RegExp(
  `^${OPENING_QUOTE}(?:(?:bearer|basic|token)[ \\t]+){0,2}${OPENING_QUOTE}`,
  'i',
);

// What is not a secret and often explains the failure: a word for "no value", the name of a secret
// and a reference to a variable, whose "}" is already cut off. After a bare "$", digits need an
// underscore next to them, because $X7K2M9QW can be a password.
const NAME = '[A-Z_][A-Z0-9_]*';
const REFERENCE = String.raw`\$(?![A-Z0-9_]*[A-Z]\d+(?![\d_]))${NAME}|\$\{${NAME}|\$(?i:env):${NAME}|%${NAME}%|\$\{\{ *secrets\.${NAME}`;
const NOT_A_SECRET = String.raw`(?i:${NO_VALUE})|(?=_*[A-Z])(?=[A-Z]*_)[A-Z_]+|${REFERENCE}`;
const PLAIN_WORD = '(?=[A-Za-z]{1,15}$)(?:[A-Z]?[a-z]*|[A-Z]+)';
const OPENING_PUNCTUATION = /^[\s"'\\([{.,;]*/;
const LEFT_OUT = new RegExp(`^(?:${NOT_A_SECRET}|${PLAIN_WORD})?$`);
const LEFT_OUT_WHEN_MASKED = new RegExp(`^(?:${NOT_A_SECRET})?$`);

// The first word ends in ":", as in "refresh token: Error: connect ECONNREFUSED".
const PHRASE = /^\S*:\s/;
/** Most values: a word with a digit in it, which is not a plain word or a name, and what ends it. */
const SIMPLE_VALUE = /^["']?(?=\D*\d)([\w+/=:-]{8,1000})([.,;)\]}]*)["']?$/;

/**
 * The values of the hidden places that are hidden on every other line too (spec 002's plan,
 * "Redaction"). A pattern often takes more than the secret, as in `password=value, user=x`.
 */
export function valuesOf(
  text: string,
  places: readonly HiddenPlace[],
  count: Count,
): Place[] {
  const values: Place[] = [];
  for (const place of places) {
    if (place.end - place.start < MIN_LENGTH) continue;
    if (isValue(text, place)) addForms(text, place, values, count);
  }
  return values;
}

/** Whether a hidden place is one value, and not a phrase or a whole key. */
function isValue(text: string, place: HiddenPlace): boolean {
  const { start, end, kind, quoted } = place;
  // A copy of a whole key matches its pattern. No value has a line break in it.
  if (kind === 'private-key') return false;
  const hidden = text.slice(start, end);
  if (kind === 'authorization-header') return !PHRASE.test(hidden);
  if (kind !== 'secret-variable' || quoted || !/\s/.test(hidden)) return true;
  // Unquoted text with a space in it goes on to the end of the line, and is often the error itself.
  const before = BEFORE_VALUE.exec(hidden)?.[0].length ?? 0;
  return !/\s/.test(hidden.slice(before));
}

/** Adds the value without its quotes, with and without "Bearer" before it and punctuation after it. */
function addForms(
  text: string,
  { start, end, kind }: Place,
  values: Place[],
  count: Count,
): void {
  const hidden = text.slice(start, end);
  const [, simple, punctuation] = SIMPLE_VALUE.exec(hidden) ?? [];
  if (simple) {
    const from = start + hidden.indexOf(simple);
    const to = from + simple.length;
    if (punctuation) {
      count(2 * STEPS_PER_FORM);
      values.push({ start: from, end: to + punctuation.length, kind });
    }
    values.push({ start: from, end: to, kind });
    return;
  }
  const unquoted = start + (FIRST_QUOTE.exec(hidden)?.[0].length ?? 0);
  const word = start + (BEFORE_VALUE.exec(hidden)?.[0].length ?? 0);
  const { shortest, ends } = possibleEnds(text, word, end);
  const notASecret = kind === 'masked-value' ? LEFT_OUT_WHEN_MASKED : LEFT_OUT;
  const bare = text.slice(word, shortest).replace(OPENING_PUNCTUATION, '');
  if (notASecret.test(bare)) return;
  const add = (from: number) => (to: number) => {
    count(STEPS_PER_FORM);
    values.push({ start: from, end: to, kind });
  };
  ends.forEach(add(word));
  if (unquoted !== word)
    possibleEnds(text, unquoted, end).ends.forEach(add(unquoted));
}

/**
 * Where a value can end. A password can end in ")", so "V)}" can be "V)}", "V)" or "V". The longest and
 * the shortest one with enough characters count: another one only adds punctuation to the shortest.
 */
function possibleEnds(text: string, start: number, end: number) {
  let ends: number[] = [];
  for (;;) {
    const last = text.charAt(end - 1);
    const written = /[27]/.test(last) && text.startsWith('\\u002', end - 6);
    const quote = written || last === '"' || last === "'";
    // The first end stays, and this one takes the place of the last.
    if (!quote && isLongEnough(text, start, end)) ends.splice(1, 1, end);
    if (end <= start || !(quote || /[\s.,;)\]}]/.test(last))) break;
    end -= written ? 6 : 1;
    if (!quote) continue;
    while (text[end - 1] === '\\') end -= 1;
    // A quote doesn't count in the length of the value before it.
    if (!isLongEnough(text, start, end)) ends = [];
  }
  return { ends, shortest: end };
}

/** The length is in code points, so an emoji counts once. */
function isLongEnough(text: string, start: number, end: number): boolean {
  return end - start >= 2 * MIN_LENGTH || EIGHT.test(text.slice(start, end));
}
