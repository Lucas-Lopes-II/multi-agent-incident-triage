import { splitLines } from '../context/select.ts';
import { type Quotes, readJsonEscapes } from './json-escapes.ts';
import {
  SECRET_PATTERNS,
  type SecretKind,
  type SecretPattern,
} from './patterns.ts';

export type RedactionResult = {
  text: string;
  /** How many secrets of each kind were replaced. Kinds that were not found are left out. */
  counts: Partial<Record<SecretKind, number>>;
};

// A class that is not exported, used only as a type. Its private member makes the type nominal:
// an object with the same fields, or a spread copy of a RedactedLog, does not fit it.
class Redacted {
  declare readonly text: string;
  declare readonly counts: RedactionResult['counts'];
  /** `text` split at its line breaks, so line numbers match the original log (FR-004). */
  declare readonly lines: readonly string[];
  declare private readonly redacted: true;
}

/**
 * A log that `redactLog` has already cleaned. Code that pages, searches or explains a log takes
 * this type, so the type checker refuses the original text, or a copy with other text in it
 * (GR-001, FR-013).
 */
export type RedactedLog = Redacted;

export class RedactionError extends Error {
  constructor(cause: unknown) {
    // A fixed message: an error must never carry log text, which may hold the secret itself.
    super('Redaction failed, so the log was not used.', { cause });
    this.name = 'RedactionError';
  }
}

// Color codes written as text, as JSON and Python print them: \u001b[0m, \x1b[0m, \033[0m, \e[0m.
const WRITTEN_COLOR_CODES =
  /(?<!\\)\\+(?:u001b|x1b|033|e|u\{1b\})(?:\[[\d;:?]*[a-z]|\([0ab])/gi;

// Color codes (CSI sequences), terminal links (OSC sequences) and the shorter escape codes. All
// start with the ESC control character, which is why the control-character lint rule is off here.
// None of them matches a line break, so every line keeps its number (FR-004).
const ANSI_CODES =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]?/g;

// Characters that nobody sees: zero-width spaces, soft hyphens, direction marks, a lone bell or
// backspace. Spaces, tabs and line breaks stay, so every line keeps its number. The separators
// U+001C to U+001F stay too: they stand between two values, as in `git log --format=%an%x1f%ae`,
// and the two would become one word without them.
const INVISIBLE =
  // eslint-disable-next-line no-control-regex
  /\p{Default_Ignorable_Code_Point}|[\p{Cc}--[\p{White_Space}\x1c-\x1f]]/gv;

/**
 * Removes color codes and invisible characters, and nothing else. A search text goes through it
 * too, so that it matches a line of the redacted log (FR-006).
 */
export function removeHiddenCharacters(text: string): string {
  return text
    .replace(ANSI_CODES, '')
    .replace(INVISIBLE, '')
    .replace(WRITTEN_COLOR_CODES, '');
}

export function marker(kind: SecretKind): string {
  return `[REDACTED:${kind}]`;
}

/**
 * Replaces every secret with a marker that names its kind, keeping the number of lines. Color
 * codes and invisible characters are removed first: one inside a secret, or between a name and its
 * value, would hide the secret.
 * It returns the whole redacted text or throws a RedactionError: never a partial result.
 */
export function redact(text: string): RedactionResult {
  try {
    const counts: Partial<Record<SecretKind, number>> = {};
    let redacted = removeHiddenCharacters(text);
    if (/\\(?:u00(?:2[267]|3[de])|\/)/i.test(redacted)) {
      return redactEscaped(redacted);
    }

    for (const pattern of SECRET_PATTERNS) {
      const result = replaceSecrets(redacted, pattern);
      redacted = result.text;
      if (result.count > 0) {
        counts[pattern.kind] = (counts[pattern.kind] ?? 0) + result.count;
      }
    }

    return { text: redacted, counts };
  } catch (error) {
    throw new RedactionError(error);
  }
}

/** Like `redact`, but the answer is a `RedactedLog`, which the type checker lets nothing else make. */
export function redactLog(text: string): RedactedLog {
  const { text: redacted, counts } = redact(text);
  // The brand exists only in the type, so the one cast to it stays in this function.
  return {
    text: redacted,
    counts,
    lines: splitLines(redacted),
  } as unknown as RedactedLog;
}

type Reading = {
  quotes: Quotes;
  /** Where each character is in the written text. */
  positions: Int32Array;
  /** For each character of the written text, the number of the pattern that hides it, or 0. */
  hidden: Uint8Array;
};

// Added to that number where a secret of the plain form starts.
const START = 128;

// Each reading, and when it differs from the last one, the plain form.
const READINGS: readonly [Quotes, RegExp][] = [
  ['as-written', /\\u002[27]/i],
  ['bare', /\\\\u002[27]/i],
  ['decoded', /^/],
];

/**
 * Hides in a text with JSON escapes what its plain form hides. Where a quoted value ends depends on
 * how the escaped quotes in it are read: the \u0022 in "a\u0022 b" is not its end. So it hides what
 * any of the readings hides.
 */
function redactEscaped(written: string): RedactionResult {
  const counts: RedactionResult['counts'] = {};
  const hidden = new Uint8Array(written.length);
  for (const [quotes, differs] of READINGS) {
    if (!differs.test(written)) continue;
    const plain = readJsonEscapes(written, quotes);
    const reading = { quotes, hidden, positions: plain.positions };
    for (const pattern of SECRET_PATTERNS) {
      const result = replaceSecrets(plain.text, pattern, reading);
      plain.text = result.text;
      if (quotes === 'decoded' && result.count > 0) {
        counts[pattern.kind] = (counts[pattern.kind] ?? 0) + result.count;
      }
    }
  }

  let output = '';
  let end = 0;
  for (let start = 0; start < hidden.length; start++) {
    const number = hidden[start];
    if (!number || start < end) continue;
    const kind = SECRET_PATTERNS[(number % START) - 1]?.kind ?? 'masked-value';
    output += written.slice(end, start);
    end = start + 1;
    while ((hidden[end] || START) < START) end += 1;
    output += markLines(written.slice(start, end), kind);
    if (number < START) counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return { text: output + written.slice(end), counts };
}

function replaceSecrets(
  text: string,
  pattern: SecretPattern,
  reading?: Reading,
): { text: string; count: number } {
  const { kind, regex } = pattern;
  // matchAll needs the global flag (g), and the indices flag (d) gives the position of the
  // `secret` group, so patterns don't have to remember either.
  const search = new RegExp(regex, [...new Set(`${regex.flags}gd`)].join(''));
  let output = '';
  let end = 0;
  let count = 0;
  const secrets: Span[] = [];

  for (const match of text.matchAll(search)) {
    const [secretStart, secretEnd] = match.indices?.groups?.secret ?? [
      match.index,
      match.index + match[0].length,
    ];
    const marked = markLines(text.slice(secretStart, secretEnd), kind);
    output += text.slice(end, secretStart) + marked;
    end = secretEnd;
    const isQuoted = Boolean(match.groups?.quote);
    if (reading) secrets.push([secretStart, end, marked.length, isQuoted]);
    count += 1;
  }
  output += text.slice(end);

  if (reading && count > 0) {
    markHidden(reading, secrets, pattern, output.length);
  }
  return { text: output, count };
}

type Span = [start: number, end: number, marker: number, isQuoted: boolean];

/** Notes the secrets in the written text, and moves the positions as the markers moved the text. */
function markHidden(
  reading: Reading,
  secrets: readonly Span[],
  pattern: SecretPattern,
  length: number,
): void {
  const { quotes, positions, hidden } = reading;
  const moved = new Int32Array(length + 1);
  const number = SECRET_PATTERNS.indexOf(pattern) + 1;
  let from = 0;
  let to = 0;
  for (const [start, end, marker, isQuoted] of secrets) {
    while (from < start) moved[to++] = positions[from++] ?? 0;
    const at = positions[start] ?? 0;
    for (const next = to + marker; to < next; to++) moved[to] = at;
    from = end;
    if (!isQuoted && quotes === 'as-written') continue;
    const hiddenEnd = positions[end] ?? 0;
    for (let i = at; i < hiddenEnd; i++) hidden[i] = number;
    if (quotes === 'decoded') hidden[at] = START + number;
  }
  while (to <= length) moved[to++] = positions[from++] ?? 0;
  reading.positions = moved;
}

// One marker per line, so every later line keeps its original number (FR-004).
function markLines(secret: string, kind: SecretKind): string {
  return secret.replace(/[^\r\n]+/g, marker(kind));
}
