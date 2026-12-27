import type { Place } from './find-values.ts';
import {
  COLON_OR_EQUALS,
  NAME_OF_A_SECRET,
  NO_VALUE,
  QUOTE,
} from './patterns.ts';

/** A place that a pattern hid, and whether a quote opened before the value. */
export type HiddenPlace = Place & { quoted: boolean };

/** Shorter values are also common words of a log, so they stay hidden only where a pattern finds them. */
const MIN_LENGTH = 8;

const OPENING_QUOTE = `(?:[$b]?${QUOTE})?`;
const FIRST_QUOTE = new RegExp(`^${OPENING_QUOTE}`, 'i');
const BEFORE_VALUE = new RegExp(
  `^${OPENING_QUOTE}(?:(?:bearer|basic|token)[ \\t]+)*${OPENING_QUOTE}`,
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
// Two words with no quote or comma, as in Terraform's "(known after apply)".
const PHRASE_IN_BRACKETS =
  /^[{[(]\s*(?![^\])}]*(?:["',]|\\u002[27]))[^\s\])}]+\s+[^\s\])}][^\])}]*[\])}]/i;
// The first word is a name, as in "credentials: api_key = value".
const NAME_FIRST = new RegExp(
  String.raw`^${NAME_OF_A_SECRET}(?:=\s|[ \t]+${COLON_OR_EQUALS})`,
  'i',
);
/** A word with a digit in it is not a plain word or a name, and nothing here can be cut off. */
const ONE_FORM = /^(?=\D*\d)[\w+/=:-]{8,}$/;

/**
 * The values of the hidden places that are hidden on every other line too (spec 002's plan,
 * "Redaction"). A pattern often takes more than the secret, as in `password=value, user=x`.
 */
export function valuesOf(
  text: string,
  places: readonly HiddenPlace[],
): Place[] {
  const values: Place[] = [];
  for (const place of places) {
    if (place.end - place.start < MIN_LENGTH) continue;
    const part = countedPart(text, place);
    if (part) addForms(text, part, values);
  }
  return values;
}

/** The part of a hidden place that counts, still with the quotes and the punctuation around it. */
function countedPart(
  text: string,
  place: HiddenPlace,
): HiddenPlace | undefined {
  const { start, end, kind, quoted } = place;
  // A copy of a whole key matches its pattern. No value has a line break in it.
  if (kind === 'private-key') return;
  const hidden = text.slice(start, end);
  if (kind === 'authorization-header') {
    return PHRASE.test(hidden) ? undefined : place;
  }
  if (kind !== 'secret-variable' || quoted || !/\s/.test(hidden)) return place;

  // Only the first word, or a list or an object to its end.
  const before = BEFORE_VALUE.exec(hidden)?.[0].length ?? 0;
  const value = hidden.slice(before);
  const word = /^\S*/.exec(value)?.[0] ?? '';
  if ([PHRASE, PHRASE_IN_BRACKETS, NAME_FIRST].some((not) => not.test(value)))
    return;
  if (/^[{[(].*["',:=]/.test(word)) return place;
  return { ...place, end: start + before + word.length };
}

/** Adds the forms of a part. The value can end before what the pattern took as its end. */
function addForms(text: string, part: HiddenPlace, values: Place[]): void {
  const { start, end, kind } = part;
  const value = text.slice(start, end);
  if (ONE_FORM.test(value)) {
    values.push({ start, end, kind });
    return;
  }
  const masked = kind === 'masked-value';
  const cuts = masked && !part.quoted ? [] : ['&', '\\u0026'];
  if (kind === 'url-password') cuts.push('@');
  const ends = [end, ...cuts.map((cut) => start + value.indexOf(cut))];
  for (let cut of ends) {
    // JSON inside JSON has more backslashes before the escape.
    while (cut < end && text[cut - 1] === '\\') cut -= 1;
    if (cut > start)
      addFormsUpTo(text, { start, end: cut, kind }, masked, values);
  }
}

/** Adds the value without its quotes, with and without "Bearer" before it and punctuation after it. */
function addFormsUpTo(
  text: string,
  { start, end, kind }: Place,
  masked: boolean,
  values: Place[],
): void {
  const hidden = text.slice(start, end);
  const unquoted = start + (FIRST_QUOTE.exec(hidden)?.[0].length ?? 0);
  const word = start + (BEFORE_VALUE.exec(hidden)?.[0].length ?? 0);
  const { ends, shortest } = possibleEnds(text, word, end);
  const notASecret = masked ? LEFT_OUT_WHEN_MASKED : LEFT_OUT;
  const bare = text.slice(word, shortest).replace(OPENING_PUNCTUATION, '');
  if (notASecret.test(bare)) return;
  for (const from of unquoted === word ? [word] : [unquoted, word]) {
    for (const to of ends) {
      if (isLongEnough(text, from, to)) {
        values.push({ start: from, end: to, kind });
      }
    }
  }
}

/**
 * Where a value can end. A password can end in ")", so "V)}" can be "V)}", "V)" or "V". Of many ends,
 * the longest and the ones nearest to the shortest count.
 */
function possibleEnds(text: string, start: number, end: number) {
  let ends: number[] = [];
  for (;;) {
    const last = text.charAt(end - 1);
    const written = /[27]/.test(last) && text.startsWith('\\u002', end - 6);
    const quote = written || last === '"' || last === "'";
    if (!quote) ends.push(end);
    if (ends.length > 16) ends.splice(1, 1);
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
  if (end - start >= 2 * MIN_LENGTH) return true;
  return Array.from(text.slice(start, end)).length >= MIN_LENGTH;
}
