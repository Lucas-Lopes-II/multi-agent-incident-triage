import type { Count, Place } from './find-values.ts';
import {
  AUTH_NAME,
  AUTH_SCHEME,
  EQUALS,
  NO_VALUE,
  QUOTE,
  SECRET_NAME_OR_PASS,
  SECRET_PATTERNS,
  SLASH,
} from './patterns.ts';

/** A place that a pattern hid, and whether a quote opened before the value. */
export type HiddenPlace = Place & { quoted: boolean };
type Log = { text: string; count: Count };

/** What each form costs in the limit of work, because it takes time and memory before the search. */
const STEPS_PER_FORM = 100;
/** What it costs to look inside a hidden text, and then each match there. */
const STEPS_PER_TEXT = 200;
const STEPS_PER_MATCH = 40;
/** The lines of a key are all different and in no order, so each one takes long to index and to find. */
const STEPS_PER_KEY_LINE = 500;
/** What each character costs that was already read, inside the match around it. */
const STEPS_PER_CHARACTER = 2;
const STEPS_PER_QUOTED_CHARACTER = 6;

/** Inside a longer quote that never closes, only the first such quote has its secrets searched. */
const MAX_OPEN_QUOTE = 10_000;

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
// Some words in brackets with no quote or comma, as in Terraform's "(known after apply)".
const PHRASE_IN_BRACKETS =
  /^[{[(]\s*(?![^\])}]*(?:["',]|\\u002[27]))[^\s\])}]+\s+[^\s\])}][^\])}]*[\])}]/i;
// The first word is a name, as in "credentials: api_key = value".
const NAME_FIRST = new RegExp(String.raw`^\S+[ \t]+${EQUALS}(?!=)`);
const OPENING_BRACKET = /^[{[(]/;
const LIST = new RegExp(String.raw`^\s*${OPENING_QUOTE}\s*[[(]`, 'i');
// A quoted text, a bracket, or what is between two commas or brackets. A quote that never closes
// goes on to the end. A named group, or \1 with the flag i, would make each match much slower.
const ITEM_OR_BRACKET = new RegExp(
  String.raw`[{}[\]()]|[$b]?(?<!\\)(${QUOTE})[^\r\n]*?(?:(?<!\\)\1|$)|[^\s,{}[\]()"'\\][^,{}[\]()"'\\]*`,
  'g',
);

// What a pattern left visible before a credential: the bracket of a list, and a known scheme.
const VISIBLE_BEFORE = new RegExp(
  String.raw`(?:\[[ \t]*(?:b?${QUOTE})?)?(?:${AUTH_SCHEME}[ \t]+){0,3}$`,
  'i',
);
/** How far before a credential it is looked for. */
const BEFORE_CREDENTIAL = 40;
const KNOWN_SCHEME = new RegExp(
  String.raw`^${OPENING_QUOTE}(?:${AUTH_SCHEME}[ \t]+){0,3}${OPENING_QUOTE}`,
  'i',
);
const FIRST_WORD = /^\S+/;
// As in "Bearer value,User-Agent=x".
const BEFORE_QUOTE_OR_COMMA = /^[^\s"',\\]+(?=["',\\]+[^\s"',\\])/;
// Any scheme, or none, and then the first of the pairs. A scheme doesn't end in a quote or a comma.
const PAIRS = new RegExp(
  String.raw`^\[?[ \t]*${OPENING_QUOTE}(?:\S*[^\s"',\\][ \t]+)?[\w.-]+${EQUALS}${QUOTE}?[^\s=,;)\]}&"'\\]`,
  'i',
);
// The first of two words, where a quote can end the second one, as in `"Authorization: ApiKey value" x`.
const UNKNOWN_SCHEME = /^[^\s"'\\]+[ \t]+(?=\S+\s*$|[^\s"'\\]+["'\\])/;
// It can also be a key without a scheme when it has a digit, or a comma, which no scheme has.
const MAYBE_A_KEY = /[\d,]/;

// The base64 lines of a key, without the time before them.
const KEY_LINE =
  /^(?:\d{4}-\d\d-\d\dT[\d:.]+Z)?[ \t]*(?<secret>[A-Za-z0-9+/]{8}[A-Za-z0-9+/]*={0,2})(?=[ \t]*$)/gm;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----$/;

/**
 * The patterns of the secrets that only the text around them shows, in the order in which they run. A
 * text without the `sign` has none of these secrets, and most texts don't have it.
 */
const INSIDE = [
  { kind: 'authorization-header' as const, sign: AUTH_NAME },
  { kind: 'url-password' as const, sign: `:${SLASH}` },
  {
    kind: 'secret-variable' as const,
    sign: `${SECRET_NAME_OR_PASS}|authorization`,
  },
].map(({ kind, sign }) => ({
  kind,
  sign: new RegExp(sign, 'i'),
  patterns: SECRET_PATTERNS.filter((pattern) => pattern.kind === kind),
}));
/** Most hidden texts: with nothing in them that could end the value or start another one. */
const ONE_VALUE = /^["']?(?:(?:bearer|basic|token) )?[^\s:=,"'\\([{]*,?["']?$/i;
const AMPERSAND = /&|(?<=\\)u0026/;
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
    for (const part of partsOf({ text, count }, place)) {
      const { start, end, quoted } = part;
      // Someone declared the whole text after ::add-mask:: a secret, and not each part of it.
      const isMasked = part === place && place.kind === 'masked-value';
      const add = (formEnd: number) => {
        const form = { start, end: formEnd, kind: place.kind };
        addForms(text, form, isMasked && formEnd === end, values, count);
      };
      add(end);
      if (isMasked && !quoted) continue;
      // The value can end earlier: at "&", or at the first "@" of a URL.
      const hidden = text.slice(start, end);
      const toAmpersand = hidden.search(AMPERSAND);
      if (toAmpersand > 0) {
        let cut = start + toAmpersand;
        // An escape starts with one backslash or, in JSON inside JSON, more.
        while (cut > start && text[cut - 1] === '\\') cut -= 1;
        add(cut);
      }
      const toHost = part.kind === 'url-password' ? hidden.indexOf('@') : -1;
      if (toHost > 0) add(start + toHost);
    }
  }
  return values;
}

/** What counts alone in a hidden place, still with the quotes and the punctuation around it. */
function* partsOf(log: Log, place: HiddenPlace): Iterable<HiddenPlace> {
  const hidden = log.text.slice(place.start, place.end);
  if (ONE_VALUE.test(hidden)) {
    yield place;
    return;
  }
  log.count(STEPS_PER_TEXT);
  if (place.kind === 'private-key') {
    // The rest of a log after a key that is cut off can have a whole key in it.
    const start = place.start + hidden.lastIndexOf('-----BEGIN ');
    const key = { ...place, start };
    if (KEY_END.test(hidden)) yield* matchesIn(log, key, KEY_LINE);
    return;
  }
  yield* valuesIn(log, place);
  // The patterns that ran before the one of this place already gave the secrets inside it a place. One
  // of the two for masked values runs first, for those in quotes, and the other one runs last.
  const runsFirst = place.kind === 'masked-value' && place.quoted;
  const own = INSIDE.findIndex(({ kind }) => kind === place.kind);
  if (own < 0 && !runsFirst) return;
  for (const { kind, sign, patterns } of INSIDE.slice(Math.max(own, 0))) {
    if (!sign.test(hidden)) continue;
    for (const { regex } of patterns) {
      for (const match of matchesIn(log, { ...place, kind }, regex, true)) {
        const values = valuesIn(log, match);
        // The items of a list inside a text are enough, without the list.
        const isList = kind === 'secret-variable' && values.length > 1;
        yield* isList ? values.filter((value) => value !== match) : values;
      }
    }
  }
}

/** The values of one secret, without the secrets that have a name of their own inside it. */
function valuesIn(log: Log, place: HiddenPlace): HiddenPlace[] {
  if (place.kind === 'authorization-header') return credentialsOf(log, place);
  if (place.kind === 'secret-variable') return variableOf(log, place);
  if (place.kind === 'masked-value') return [place, ...itemsOf(log, place)];
  return [place];
}

/** The matches of a pattern in a place. With `nested`, also those inside the secret of another one. */
function* matchesIn(
  { text, count }: Log,
  { start, end: placeEnd, kind }: HiddenPlace,
  regex: RegExp,
  nested = false,
): Iterable<HiddenPlace> {
  const part = text.slice(start, placeEnd);
  let read = start;
  // Not matchAll, which builds the pattern again: over a million places come through here. So nothing
  // may use the same pattern between two matches.
  regex.lastIndex = 0;
  for (let match = regex.exec(part); match; match = regex.exec(part)) {
    const { secret = '', quote } = match.groups ?? {};
    const { length } = secret;
    const quoted = quote !== undefined;
    const end = start + regex.lastIndex;
    const readAgain = Math.max(0, Math.min(read, end) - (end - length));
    const each = quoted ? STEPS_PER_QUOTED_CHARACTER : STEPS_PER_CHARACTER;
    const once = kind === 'private-key' ? STEPS_PER_KEY_LINE : STEPS_PER_MATCH;
    count(once + each * readAgain);
    // Quotes that never close end at the same place, and each one is read up to there.
    const isOpen = quoted && end === read && length > MAX_OPEN_QUOTE;
    read = Math.max(read, end);
    if (length >= MIN_LENGTH) yield { start: end - length, end, kind, quoted };
    if (nested && !isOpen) regex.lastIndex -= length;
  }
}

const isPhrase = (value: string) =>
  PHRASE.test(value) || PHRASE_IN_BRACKETS.test(value);

function variableOf(log: Log, place: HiddenPlace): HiddenPlace[] {
  const hidden = log.text.slice(place.start, place.end);
  const before = BEFORE_VALUE.exec(hidden)?.[0].length ?? 0;
  const value = hidden.slice(before);
  const start = place.start + before;
  if (!place.quoted && isPhrase(value)) return [];
  const items = itemsOf(log, { ...place, start });
  if (place.quoted || !/\s/.test(value)) return [place, ...items];
  if (NAME_FIRST.test(value)) return items;
  const word = FIRST_WORD.exec(value)?.[0] ?? '';
  // The first word of an object is often one of its names.
  if (OPENING_BRACKET.test(value) && /["',:=]/.test(word))
    return [place, ...items];
  return [{ ...place, end: start + word.length }, ...items];
}

/** The items of a list, without those of its objects, where only the name of a value makes it a secret. */
function itemsOf({ text, count }: Log, place: HiddenPlace): HiddenPlace[] {
  // An item can be a list too, in quotes of its own, and then its items come after it.
  const found = [place];
  for (const { start, end, kind } of found) {
    const list = text.slice(start, end);
    const opening = LIST.exec(list)?.[0];
    if (!opening) continue;
    let [lists, objects] = [0, 0];
    ITEM_OR_BRACKET.lastIndex = opening.length - 1;
    do {
      const match = ITEM_OR_BRACKET.exec(list);
      if (!match) break;
      const [item, quote] = match;
      count(STEPS_PER_MATCH + item.length);
      if (item === '{') objects += 1;
      else if (item === '}') objects -= 1;
      else if (item === '[' || item === '(') lists += 1;
      else if (item === ']' || item === ')') lists -= 1;
      else if (objects === 0 && item.length >= MIN_LENGTH) {
        const to = start + ITEM_OR_BRACKET.lastIndex;
        const from = to - item.length;
        const quoted = quote !== undefined;
        found.push({ start: from, end: to, kind, quoted });
      }
    } while (lists + objects > 0);
  }
  return found.slice(1);
}

/** A header is hidden with all that comes after its credential, so the credential counts alone too. */
function credentialsOf(log: Log, place: HiddenPlace): HiddenPlace[] {
  const { start, end } = place;
  const hidden = log.text.slice(start, end);
  const isInBrackets = hidden.startsWith('[');
  if (!isInBrackets && isPhrase(hidden)) return [];
  const before = log.text.slice(Math.max(0, start - BEFORE_CREDENTIAL), start);
  const visible = isInBrackets ? '' : (VISIBLE_BEFORE.exec(before)?.[0] ?? '');
  const all = { ...place, start: start - visible.length };
  const written = visible + hidden;
  // Without quotes, the commas are between the pairs of one credential.
  const isList =
    written.startsWith('[') && (/["'\\]/.test(visible) || !PAIRS.test(written));
  if (!isList) return [place, ...credentialIn(log, all)];
  const credentials = itemsOf(log, all).flatMap((item) => {
    log.count(STEPS_PER_FORM);
    return credentialIn(log, item);
  });
  return [place, ...credentials];
}

/** The first word after the scheme, unless there are pairs, which count by their names. */
function credentialIn({ text }: Log, place: HiddenPlace): HiddenPlace[] {
  const written = text.slice(place.start, place.end);
  if (PAIRS.test(written)) return [];
  const known = KNOWN_SCHEME.exec(written)?.[0] ?? '';
  const credential = written.slice(known.length);
  const scheme = /\s/.test(known) ? null : UNKNOWN_SCHEME.exec(credential);
  const second = scheme?.[0].length ?? 0;
  const words = scheme && MAYBE_A_KEY.test(scheme[0]) ? [0, second] : [second];
  const parts: HiddenPlace[] = [];
  for (const from of words) {
    const word = credential.slice(from);
    const start = place.start + known.length + from;
    for (const regex of [FIRST_WORD, BEFORE_QUOTE_OR_COMMA]) {
      const length = regex.exec(word)?.[0].length ?? 0;
      if (length >= MIN_LENGTH)
        parts.push({ ...place, start, end: start + length });
    }
  }
  return parts;
}

/** Adds the value without its quotes, with and without "Bearer" before it and punctuation after it. */
function addForms(
  text: string,
  { start, end, kind }: Place,
  isMasked: boolean,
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
  count(end - shortest);
  const notASecret = isMasked ? LEFT_OUT_WHEN_MASKED : LEFT_OUT;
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
