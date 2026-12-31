import { type Count, EIGHT, type Place } from './find-values.ts';
import {
  AUTH_SCHEME,
  EQUALS,
  FIRST_VALUE,
  NO_VALUE,
  nextSecret,
  QUOTE,
  SECRET_NAME_OR_PASS,
  SECRET_PATTERNS,
  unclearEndsOf,
} from './patterns.ts';
import { readEscapes } from './read-escapes.ts';

/** A place that a pattern hid, the quote that opened before the value, and if the hidden text is just that. */
export type HiddenPlace = Place & {
  quote: string | undefined;
  isOwn: boolean;
  /** Its name was inside the hidden text of another secret. */
  isCovered?: boolean;
};
type Log = { text: string; count: Count };

/** What each form costs in the limit of work, because it takes time and memory before the search. */
const STEPS_PER_FORM = 50;
/** For a header inside a hidden text, whose credential takes longer to find. */
const STEPS_PER_HEADER = 500;
/** For each value. A log with too many of them must end at the limit before the search, which is slow. */
const STEPS_PER_VALUE = 300;
/** For a part of a hidden text, such as an item of a list, which is found together with others. */
const STEPS_PER_PART = 150;
/** To read a value with a backslash, besides one for each character. */
const STEPS_TO_READ = 60;
/** To look inside a hidden text, and for each match, item or bracket there. */
const STEPS_PER_MATCH = 40;
/** For each character that was already read, that is cut off an end, or of a value without quotes. */
const STEPS_PER_CHARACTER = 10;

/** Inside a longer quote that never closes, only the first such quote has its secrets searched. */
const MAX_OPEN_QUOTE = 10_000;

/** No password is longer, and to count a longer text for each quote that can close it takes too long. */
export const MAX_PASSWORD = 1_000;

/** Shorter values are also common words of a log, so they stay hidden only where a pattern finds them. */
const MIN_LENGTH = 8;

const OPENING_QUOTE = `(?:[$b]?${QUOTE})?`;
const FIRST_QUOTE = new RegExp(`^${OPENING_QUOTE}`, 'i');
const OWN_QUOTE = new RegExp(`^[$b]?(${QUOTE})`, 'i');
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
const WRITTEN_PUNCTUATION = /\\u00(?:2[0279ce]|3b|[57]d)$/i;
const OPENING_PUNCTUATION = /^[\s"'\\([{.,;]*/;
const LEFT_OUT = new RegExp(`^(?:${NOT_A_SECRET}|${PLAIN_WORD})?$`);
const LEFT_OUT_WHEN_MASKED = new RegExp(`^(?:${NOT_A_SECRET})?$`);
/** A longer value with a backslash is not one of these, and it takes time to read. */
const MAX_ESCAPED_NAME = 1_000;

// The first word ends in ":", as in "refresh token: Error: connect ECONNREFUSED", and not in a list.
const PHRASE = /^(?![{[(]\S*["'\\,{[(\])}])\S*:\s/;
// No text after the first word, as in "Authorization: Bearer value: ", so it is no phrase.
const WORD_AND_COLON = new RegExp(String.raw`^\S+:\s+b?${QUOTE}$`, 'i');
// Some words in brackets with no quote or comma, as in Terraform's "(known after apply)".
const PHRASE_IN_BRACKETS =
  /^[{[(](?=[^\])}]*[\])}])(?![^\])}]*(?:["',]|\\u002[27]))\s*(?!\{|[[(]\s)[^\s\])}]+\s+[^\s\])}][^\])}]*[\])}]/i;
// The first word is a name, as in "credentials: api_key = value".
const NAME_FIRST = new RegExp(String.raw`^\S+[ \t]+${EQUALS}(?!=)`);
const LIST = new RegExp(String.raw`^\s*(?:[$b]?${QUOTE}\s*)?[[(]`, 'i');
// A quoted text, a bracket, or what is between two commas or brackets. A quote that never closes
// goes on to the end. A named group, or \1 with the flag i, would make each match much slower.
// Without quotes, an item can hold escapes, but no written quote or line break: the last part takes the
// break, so that its "n" doesn't start the next item. V8's stack needs the limit of the repeat.
const ESCAPE_IN_ITEM = String.raw`(?<!\\)\\+(?=[^\s,{}[\]()"'\\nrt])(?!u002[27]|u000[aAdD9])`;
const ITEM_CHARACTERS = String.raw`[^,{}[\]()"'\\]*`;
const ITEM_OR_BRACKET = new RegExp(
  String.raw`[{}[\]()]|[$b]?(?<!\\)(${QUOTE})[^\r\n]*?(?:(?<!\\)\1|$)` +
    String.raw`|(?:[^\s,{}[\]()"'\\]|${ESCAPE_IN_ITEM})${ITEM_CHARACTERS}(?:${ESCAPE_IN_ITEM}${ITEM_CHARACTERS}){0,1000}` +
    String.raw`|(?<!\\)\\+(?:[nrt]|u000[aAdD9])`,
  'g',
);

const SCHEMES = String.raw`(?:${AUTH_SCHEME}[ \t]+){0,3}`;
const KNOWN = new RegExp(`^${OPENING_QUOTE}${SCHEMES}${OPENING_QUOTE}`, 'i');
// What a pattern left visible before a credential: the bracket of a list, and a known scheme.
const VISIBLE_BEFORE = new RegExp(
  String.raw`(?:\[[ \t]*(?:b?${QUOTE})?)?${SCHEMES}$`,
  'i',
);
const BEFORE_CREDENTIAL = 150;
// As in "name":"Authorization","value":"Bearer value".
const VALUE_FIELD = new RegExp(String.raw`^\w*value${QUOTE}\s*[:=]>?\s*`, 'i');
const HEADER_FIELD = /authorization[^{}]*value(?:\W|u0022|u0027)*$/i;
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

// The base64 lines of a key, without the time before them. Their characters can be escapes, such as \/.
const BASE64_ESCAPE = String.raw`\\+(?:\/|u00(?:2[bf]|3\d|[46][1-9a-f]|[57][0-9a]))`;
const BASE64_LINE = String.raw`(?<secret>(?=(?:[a-z0-9+/]|${BASE64_ESCAPE}){8})[a-z0-9+/]*(?:${BASE64_ESCAPE}[a-z0-9+/]*){0,1000}(?:=|\\+u003d){0,2})`;
const KEY_LINE = new RegExp(
  String.raw`^(?:\d{4}-\d\d-\d\dT[\d:.]+Z)?[ \t]*${BASE64_LINE}(?=[ \t]*$)`,
  'gim',
);
// The same lines in a key that is written on one line, with \n or spaces between them.
const KEY_LINE_IN_LINE = new RegExp(
  String.raw`(?<=\s|\\(?:[nrt]|u000[ad9]))${BASE64_LINE}(?=\s|\\+(?:[nrt]|u000[ad9]))`,
  'gi',
);
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----$/;
// A line break or a tab that is written as text.
const WRITTEN_BREAK = /(?<!\\)\\+(?:[nrt]|u000[aAdD9])/;

// The secrets that only the text around them shows, in the order in which their patterns run.
export const INSIDE = SECRET_PATTERNS.filter(({ kind }) =>
  /^(?:authorization-header|url-password|secret-variable)$/.test(kind),
);
/** A text without this has none of these secrets, and most texts don't have it. */
const SIGN = new RegExp(`@|authorization|${SECRET_NAME_OR_PASS}`, 'i');
/** Most hidden texts: with nothing in them that could end the value or start another one. */
const ONE_VALUE = /^["']?(?:(?:bearer|basic|token) )?[^\s:=,"'\\([{]*,?["']?$/i;
/** What the patterns find by its own letters, which is fast. */
const TOKEN = /^(?:github-token|aws-access-key|google-api-key|jwt)$/;
const AMPERSAND = /(?<!\\)(?:\\*&|\\+u0026)/;
/** Most values: a word with a digit in it, which is not a plain word or a name, and what ends it. */
const SIMPLE_VALUE = /^["']?(?=\D*\d)([\w+/=:-]{8,1000})([.,;)\]}]*)["']?$/;
/** The same before a written line break, as in value\nDone. It has nothing that could be a name. */
const SIMPLE_LINE =
  /^["']?(?=[^\d\\]*\d)([\w+/-]{8,1000})(\\+(?:[nrt]|u000[aAdD9])[\w+/-]*)["']?$/;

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
    let before: Place | undefined;
    let last: Place | undefined;
    // The price of a hidden text includes its first two parts.
    let included = 2;
    for (const part of partsOf({ text, count }, place)) {
      const { start, end } = part;
      if (end - start < MIN_LENGTH) continue;
      // A header can be its own credential, which counts only once.
      if (before?.start === start && before.end === end) continue;
      before = part;
      const { kind, quote } = place;
      // Someone declared the whole text after ::add-mask:: a secret, and not each part of it.
      const isWhole = start === place.start;
      if (TOKEN.test(kind)) count(STEPS_PER_FORM);
      else if (isWhole || kind === 'private-key') count(STEPS_PER_VALUE);
      else if (included > 0) included -= 1;
      else count(STEPS_PER_PART);
      addForms(text, { start, end, kind }, isWhole, values, count);
      if (isWhole && kind === 'masked-value' && !quote) continue;
      // The value can end earlier: at "&", or at the first "@" of a URL.
      const hidden = text.slice(start, end);
      const toHost = part.kind === 'url-password' ? hidden.indexOf('@') : -1;
      for (const length of [hidden.search(AMPERSAND), toHost]) {
        const cut = { start, end: start + length, kind };
        // The value and its first line can have the same one.
        const isDone = last?.start === start && last.end === cut.end;
        if (length <= 0 || isDone) continue;
        count(STEPS_PER_PART);
        addForms(text, cut, false, values, count);
        last = cut;
      }
    }
  }
  return values;
}

const isOneValue = (hidden: string) =>
  ONE_VALUE.test(hidden) || SIMPLE_LINE.test(hidden);

/** What counts alone in a hidden place, still with the quotes and the punctuation around it. */
function partsOf(log: Log, place: HiddenPlace): Place[] {
  const hidden = log.text.slice(place.start, place.end);
  if (isOneValue(hidden)) return [place];
  log.count(STEPS_PER_MATCH);
  if (place.kind === 'private-key') {
    // The rest of a log after a key that is cut off can have a whole key in it.
    const start = place.start + hidden.lastIndexOf('-----BEGIN ');
    const isOneLine = !/[\r\n]/.test(log.text.slice(start, place.end));
    const line = isOneLine ? KEY_LINE_IN_LINE : KEY_LINE;
    const lines = matchesIn(log, { ...place, start }, line);
    return KEY_END.test(hidden) ? [...lines] : [];
  }
  // Not flat() or push(...), because one is slow and the other fails on a long list.
  const parts = valuesIn(log, place);
  // With an open quote, it can go on over the whole log, and so can each secret inside it.
  if (place.isCovered && hidden.length > MAX_PASSWORD) return parts;
  for (const { kind, regex } of SIGN.test(hidden) ? INSIDE : []) {
    for (const match of matchesIn(log, { ...place, kind }, regex)) {
      const values = valuesIn(log, match);
      // The items of a list inside a text are enough, without the list. In quotes, it can be a password.
      const isList =
        kind === 'secret-variable' &&
        (!match.quote || match.end - match.start > MAX_PASSWORD) &&
        LIST.test(log.text.slice(match.start, match.end)) &&
        values.some(({ start }) => start !== match.start);
      for (const value of values)
        if (!isList || value !== match) parts.push(value);
    }
  }
  return parts;
}

/** The values of one secret, without the secrets that have a name of their own inside it. */
function valuesIn(log: Log, place: HiddenPlace): Place[] {
  const hidden = log.text.slice(place.start, place.end);
  if (isOneValue(hidden)) return [place];
  const values = valuesUpTo(log, place, hidden);
  if (!place.quote) return values;
  // The value can have quotes of its own after the first one, as in "API_KEY='value:' ./deploy.sh".
  const own = OWN_QUOTE.exec(hidden)?.[1] ?? place.quote;
  for (const quote of new Set([place.quote, own]))
    for (const length of unclearEndsOf(hidden, quote)) {
      if (length > MAX_PASSWORD) continue;
      log.count(STEPS_PER_MATCH);
      const cut = { ...place, end: place.start + length };
      const text = hidden.slice(0, length);
      for (const value of valuesUpTo(log, cut, text)) values.push(value);
    }
  return values;
}

/** The values of a hidden text that ends where its place does. */
function valuesUpTo(log: Log, place: HiddenPlace, hidden: string): Place[] {
  const values = valuesInPart(log, place);
  if (LIST.test(hidden))
    return values.concat(values.flatMap((one) => firstLineOf(log, one) ?? []));
  const line = firstLineOf(log, place);
  // When each value ends before the break already, as the first word of a text does, it cuts nothing.
  const isCut = ({ end }: Place) => end > (line?.end ?? end);
  if (!line || (values.length && !values.some(isCut))) return values;
  const text = hidden.slice(0, line.end - line.start);
  return values.concat(isOneValue(text) ? line : valuesUpTo(log, line, text));
}

/**
 * The part of a value before its first written line break or tab, which counts like a line that ends
 * there. So the phrase of token: Error:\nrefused doesn't count. A list has one for each of its items.
 */
function firstLineOf<T extends Place>({ text }: Log, place: T) {
  const { start, end, kind } = place;
  const hidden = text.slice(start, end);
  const length = hidden.includes('\\') ? hidden.search(WRITTEN_BREAK) : 0;
  if (length < MIN_LENGTH || LIST.test(hidden)) return;
  if (SIMPLE_LINE.test(hidden)) return; // addForms adds its short form.
  const isText = kind === 'masked-value' || startsWithQuote(hidden);
  if (!isText && PHRASE.test(`${hidden.slice(0, length)} `)) return;
  return { ...place, end: start + length };
}

function valuesInPart(log: Log, place: HiddenPlace): Place[] {
  if (place.kind === 'authorization-header') return credentialsOf(log, place);
  if (place.kind === 'masked-value') return [place, ...itemsOf(log, place)];
  if (place.kind !== 'secret-variable') return [place];
  const isHeader = HEADER_FIELD.test(textBefore(log, place.start));
  const credentials = isHeader ? credentialsOf(log, place) : [];
  return [...variableOf(log, place), ...credentials];
}

const textBefore = ({ text }: Log, start: number) =>
  text.slice(Math.max(0, start - BEFORE_CREDENTIAL), start);

/** The matches of a pattern in a place, also those inside the secret of another match. */
function* matchesIn(log: Log, place: Place, regex: RegExp) {
  const { start, kind } = place;
  const part = log.text.slice(start, place.end);
  const isKey = kind === 'private-key';
  const steps =
    kind === 'authorization-header' ? STEPS_PER_HEADER : STEPS_PER_MATCH;
  let read = start;
  // Not matchAll, which builds the pattern again: over a million places come through here. So nothing
  // may use the same pattern between two matches.
  regex.lastIndex = 0;
  let found = nextSecret(regex, part);
  for (; found; found = nextSecret(regex, part)) {
    const { quote } = found;
    const length = found.end - found.start;
    const end = start + found.end;
    const readAgain = Math.max(0, Math.min(read, end) - (end - length));
    // The end of a value without quotes takes a search of its own.
    const searched = quote || isKey ? 0 : length;
    log.count(steps + STEPS_PER_CHARACTER * (readAgain + searched));
    // Quotes that never close end at the same place, and each one is read up to there.
    const isOpen = quote && end === read && length > MAX_OPEN_QUOTE;
    read = Math.max(read, end);
    if (length >= MIN_LENGTH)
      yield { ...found, start: end - length, end, kind };
    if (!isKey && !isOpen) regex.lastIndex -= length;
  }
}

const startsWithQuote = (hidden: string) =>
  FIRST_QUOTE.exec(hidden)?.[0] !== '';

const isPhrase = (value: string) =>
  PHRASE.test(value) || PHRASE_IN_BRACKETS.test(value);

function variableOf(log: Log, place: HiddenPlace): Place[] {
  const hidden = log.text.slice(place.start, place.end);
  const before = BEFORE_VALUE.exec(hidden)?.[0].length ?? 0;
  const value = hidden.slice(before);
  const start = place.start + before;
  if (!place.quote && isPhrase(value)) return [];
  const items = itemsOf(log, { ...place, start });
  // The quote can also open before the name, as in "token=value was refused".
  const inQuotes = place.quote && startsWithQuote(hidden);
  // Or before a value with quotes of its own, as in "API_KEY='value' ./deploy.sh".
  // `isOwn` only saves time: such a hidden text is all one value, so this would find nothing in it.
  const own = FIRST_VALUE.exec(inQuotes && !place.isOwn ? hidden : '')?.[0];
  if (own && own.length < hidden.length)
    return [place, { ...place, end: place.start + own.length }, ...items];
  // The first word of an object is often one of its names.
  const isObject = /^[{[(]\S*["',:=]/.test(value);
  if (inQuotes || !/\s/.test(value) || isObject || isPhrase(value))
    return [place, ...items];
  const whole = place.quote ? [place] : [];
  if (NAME_FIRST.test(value)) return [...whole, ...items];
  const word = FIRST_WORD.exec(value)?.[0] ?? '';
  return [...whole, { ...place, end: start + word.length }, ...items];
}

/** The items of a list, without those of its objects, where only the name of a value makes it a secret. */
function itemsOf({ text, count }: Log, place: Place): Place[] {
  // An item can be a list too, in quotes of its own, and then its items come after it.
  const found = [place];
  for (const { start, end } of found) {
    const list = text.slice(start, end);
    const opening = LIST.exec(list)?.[0];
    if (!opening) continue;
    let [lists, objects] = [0, 0];
    ITEM_OR_BRACKET.lastIndex = opening.length - 1;
    do {
      const match = ITEM_OR_BRACKET.exec(list);
      if (!match) break;
      const [item] = match;
      count(STEPS_PER_MATCH + item.length);
      if (item === '{') objects += 1;
      else if (item === '}') objects -= 1;
      else if (item === '[' || item === '(') lists += 1;
      else if (item === ']' || item === ')') lists -= 1;
      else if (objects === 0 && item.length >= MIN_LENGTH) {
        const from = start + match.index;
        found.push({ ...place, start: from, end: from + item.length });
      }
    } while (lists + objects > 0);
  }
  return found.slice(1);
}

/** A header is hidden with all that comes after its credential, so the credential counts alone too. */
function credentialsOf(log: Log, place: HiddenPlace): Place[] {
  const field = VALUE_FIELD.exec(log.text.slice(place.start, place.end));
  const start = place.start + (field?.[0].length ?? 0);
  const hidden = log.text.slice(start, place.end);
  const before = hidden.startsWith('[') ? '' : textBefore(log, start);
  const visible = VISIBLE_BEFORE.exec(before)?.[0] ?? '';
  const written = visible + hidden;
  const inBrackets = written.startsWith('[');
  const [, firstItem = ''] = /^\[\s*(?!b?["'\\])([^\]]*)/.exec(written) ?? [];
  const isWord = place.quote && WORD_AND_COLON.test(hidden);
  if (!isWord && isPhrase(inBrackets ? firstItem : hidden)) return [];
  // Without quotes, the commas are between the pairs of one credential.
  const isList = inBrackets && (/["'\\]/.test(visible) || !PAIRS.test(written));
  const all = { ...place, start: start - visible.length };
  const items = isList ? itemsOf(log, all) : [all];
  return [place, ...items.flatMap((item) => credentialIn(log, item))];
}

/** The first word after the scheme, unless there are pairs, which count by their names. */
function credentialIn({ text, count }: Log, place: Place): Place[] {
  count(STEPS_PER_FORM);
  const written = text.slice(place.start, place.end);
  if (PAIRS.test(written)) return [];
  const known = KNOWN.exec(written)?.[0] ?? '';
  const [scheme = ''] = /\s/.test(known)
    ? []
    : (UNKNOWN_SCHEME.exec(written.slice(known.length)) ?? []);
  const words = [known.length + scheme.length];
  // It can also be a key without a scheme when it has a digit, or a comma, which no scheme has.
  if (/[\d,]/.test(scheme)) words.push(known.length);
  return words.flatMap((from) =>
    [FIRST_WORD, BEFORE_QUOTE_OR_COMMA].map((regex) => {
      const word = regex.exec(written.slice(from))?.[0] ?? '';
      const start = place.start + from;
      return { ...place, start, end: start + word.length };
    }),
  );
}

/** Adds the value without its quotes, with and without "Bearer" before it and punctuation after it. */
function addForms(
  text: string,
  { start, end, kind }: Place,
  isWhole: boolean,
  values: Place[],
  count: Count,
): void {
  const hidden = text.slice(start, end);
  const [, simple, after] =
    SIMPLE_VALUE.exec(hidden) ?? SIMPLE_LINE.exec(hidden) ?? [];
  if (simple) {
    const from = start + hidden.indexOf(simple);
    const to = from + simple.length;
    if (after) {
      count(isWhole ? 2 * STEPS_PER_FORM : STEPS_PER_FORM);
      values.push({ start: from, end: to + after.length, kind });
    }
    values.push({ start: from, end: to, kind });
    return;
  }
  const unquoted = start + (FIRST_QUOTE.exec(hidden)?.[0].length ?? 0);
  const word = start + (BEFORE_VALUE.exec(hidden)?.[0].length ?? 0);
  const { shortest, ends } = possibleEnds(text, word, end, count);
  const isMasked = isWhole && kind === 'masked-value';
  const notASecret = isMasked ? LEFT_OUT_WHEN_MASKED : LEFT_OUT;
  const bare = hidden.includes('\\')
    ? bareReadOf(hidden, count)
    : text.slice(word, shortest).replace(OPENING_PUNCTUATION, '');
  if (notASecret.test(bare)) return;
  const add = (from: number) => (to: number) => {
    count(STEPS_PER_FORM);
    values.push({ start: from, end: to, kind });
  };
  ends.forEach(add(word));
  if (unquoted !== word)
    possibleEnds(text, unquoted, end, count).ends.forEach(add(unquoted));
}

/** A value as it is read, without what is around it. A backslash in it stays: it is no plain word. */
function bareReadOf(hidden: string, count: Count): string {
  if (hidden.length > MAX_ESCAPED_NAME) return hidden;
  count(STEPS_TO_READ + hidden.length);
  const escaped = readEscapes(hidden);
  if (/[A-Za-z0-9]\\+[A-Za-z0-9]/.test(escaped)) return escaped;
  const read = escaped.replaceAll('\\', '');
  const start = BEFORE_VALUE.exec(read)?.[0].length ?? 0;
  const { shortest } = possibleEnds(read, start, read.length, count);
  return read.slice(start, shortest).replace(OPENING_PUNCTUATION, '');
}

/**
 * Where a value can end. A password can end in ")", so "V)}" can be "V)}", "V)" or "V". The longest and
 * the shortest one with enough characters count: another one only adds punctuation to the shortest.
 */
function possibleEnds(text: string, start: number, end: number, count: Count) {
  let ends: number[] = [];
  const longest = end;
  for (;;) {
    const isWritten = WRITTEN_PUNCTUATION.test(text.slice(end - 6, end));
    const from = end - (isWritten ? 6 : 1);
    const last = readEscapes(text.slice(from, end));
    const quote = last === '"' || last === "'";
    // The first end stays, and this one takes the place of the last.
    if (!quote && isLongEnough(text, start, end)) ends.splice(1, 1, end);
    if (end <= start || !(quote || /[\s.,;)\]}]/.test(last))) break;
    end = from;
    if (quote || isWritten) while (text[end - 1] === '\\') end -= 1;
    // A quote doesn't count in the length of the value before it.
    if (quote && !isLongEnough(text, start, end)) ends = [];
  }
  count(STEPS_PER_CHARACTER * (longest - end));
  return { ends, shortest: end };
}

/** The length is in code points, so an emoji counts once. */
function isLongEnough(text: string, start: number, end: number): boolean {
  return end - start >= 2 * MIN_LENGTH || EIGHT.test(text.slice(start, end));
}
