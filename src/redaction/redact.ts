import { splitLines } from '../context/select.ts';
import { countTo, findValues, type Place } from './find-values.ts';
import { type HiddenPlace, valuesOf } from './hidden-values.ts';
import {
  nextSecret,
  SECRET_PATTERNS,
  secretsAfter,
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

/**
 * The most text that a step of the redaction may write, in bytes of UTF-8 (spec 002, FR-011). The
 * cache of the logs has the same limit, so it can keep every log that redaction accepts.
 */
export const MAX_REDACTED_BYTES = 100 * 1024 * 1024;

export type RedactionProblem = 'too-large' | 'failed';

// Fixed messages: an error must never carry log text, which may hold the secret itself.
const MESSAGES: Record<RedactionProblem, string> = {
  'too-large':
    'Hiding the secrets of this log made it larger than 100 MB, so it was not used. ' +
    'Cut the log to the part with the failure and try again.',
  failed: 'Redaction failed, so the log was not used.',
};

export class RedactionError extends Error {
  readonly problem: RedactionProblem;

  constructor(problem: RedactionProblem, options?: ErrorOptions) {
    super(MESSAGES[problem], options);
    this.name = 'RedactionError';
    this.problem = problem;
  }
}

/**
 * The text that one step writes. It stops the redaction as soon as it passes the limit, because a
 * marker is longer than a short secret: a whole step could fill the memory first.
 */
class StepText {
  private counted = '';
  private bytes = 0;
  /** Counted together, because to count each part takes seconds in a log full of secrets. */
  private parts = '';

  add(part: string): void {
    this.parts += part;
    if (this.parts.length > PIECE_CHARS) this.countParts();
  }

  get text(): string {
    return this.countParts();
  }

  private countParts(): string {
    this.bytes += Buffer.byteLength(this.parts);
    if (this.bytes > MAX_REDACTED_BYTES) throw new RedactionError('too-large');
    this.counted += this.parts;
    this.parts = '';
    return this.counted;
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
 * It returns the whole redacted text or throws a RedactionError: never a partial result. One reason
 * is a text over `MAX_REDACTED_BYTES` after any step.
 */
export function redact(text: string): RedactionResult {
  try {
    const counts: Partial<Record<SecretKind, number>> = {};
    const original = new StepText();
    original.add(removeHiddenCharacters(text));
    const hidden = hideSecrets(original.text);
    const { text: redacted, copies } = hideCopies(original.text, hidden);
    for (const { kind } of [...hidden.places, ...copies]) {
      counts[kind] = (counts[kind] ?? 0) + 1;
    }

    return { text: redacted, counts };
  } catch (error) {
    if (error instanceof RedactionError) throw error;
    throw new RedactionError('failed', { cause: error });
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

/** A place in the original text, and what is shown there. */
export type Replacement = Place & { shown: string };

export type HiddenSecrets = {
  text: string;
  /** Where each secret was in the original text, also one that is inside a longer one. */
  places: readonly HiddenPlace[];
  /** What changed in the original text, in order. */
  replacements: readonly Replacement[];
};

/**
 * Replaces every secret of a text without hidden characters, and says where it was. Only `redact`
 * may call it: the places show where the secrets are.
 */
export function hideSecrets(text: string): HiddenSecrets {
  return SECRET_PATTERNS.reduce(replaceSecrets, {
    text,
    places: [],
    replacements: [],
  });
}

function replaceSecrets(
  before: HiddenSecrets,
  pattern: SecretPattern,
): HiddenSecrets {
  const { text } = before;
  const { kind, regex } = pattern;
  // Shared by the secrets without a line break, because a log can have millions of them.
  const mark = marker(kind);
  const places: HiddenPlace[] = [];
  const replacements: Replacement[] = [];
  const output = new StepText();
  let end = 0;
  // The next replacement that an earlier pattern made, and how far the text before it is from its
  // place in the original.
  let next = 0;
  let shift = 0;
  const startOf = (earlier: Replacement) => earlier.start - shift;
  const endOf = (earlier: Replacement) =>
    startOf(earlier) + earlier.shown.length;
  const pass = (earlier: Replacement) => {
    shift += earlier.end - earlier.start - earlier.shown.length;
    next += 1;
    return before.replacements[next];
  };

  // Says where a position is in the original text, from left to right. A secret can also start at the
  // last quote of the one before, because no marker is there.
  const inOriginal = () => {
    let [at, moved] = [next, shift];
    return (position: number) => {
      let earlier = before.replacements[at];
      while (earlier && earlier.start - moved < position) {
        const { start, end, shown } = earlier;
        // A place inside a marker counts from the start of what the marker hides.
        if (start - moved + shown.length > position) return start;
        moved += end - start - shown.length;
        at += 1;
        earlier = before.replacements[at];
      }
      return position + moved;
    };
  };

  // Not matchAll, which builds the pattern again on each call.
  regex.lastIndex = 0;
  let found = nextSecret(regex, text);
  for (; found; found = nextSecret(regex, text)) {
    const { start: secretStart, quote } = found;
    const others = secretsAfter(text, found, pattern);
    const secretEnd = others.at(-1)?.end ?? found.end;
    regex.lastIndex = secretEnd;
    const secret = text.slice(secretStart, secretEnd);

    let earlier = before.replacements[next];
    while (earlier && endOf(earlier) <= secretStart) {
      replacements.push(earlier);
      earlier = pass(earlier);
    }
    // One marker covers them all, and each of them keeps a place of its own.
    if (others.length > 0) {
      const originalAt = inOriginal();
      for (const one of [{ ...found, kind }, ...others])
        places.push({
          ...one,
          start: originalAt(one.start),
          end: originalAt(one.end),
        });
    }
    // The markers that the secret touches become a part of the new replacement. They are taken whole,
    // because a header hides only the first line of a private key's marker.
    let from = secretStart;
    let to = secretEnd;
    const shiftBefore = shift;
    // A marker can stand for the closing quote and what follows it, as in 'ab=pass=' x.
    const isOwn = found.isOwn && !(earlier && startOf(earlier) < secretEnd);
    while (earlier && startOf(earlier) < secretEnd) {
      from = Math.min(from, startOf(earlier));
      to = Math.max(to, endOf(earlier));
      earlier = pass(earlier);
    }

    const shown =
      text.slice(from, secretStart) +
      (/[\r\n]/.test(secret) ? markLines(secret, kind) : mark) +
      text.slice(secretEnd, to);
    output.add(text.slice(end, from));
    output.add(shown);
    end = to;
    const start = from + shiftBefore;
    const replacement = { start, end: to + shift, kind, shown, quote, isOwn };
    if (others.length === 0) places.push(replacement);
    replacements.push(replacement);
  }
  if (places.length === 0) return before;

  output.add(text.slice(end));
  return {
    text: output.text,
    places: before.places.concat(places),
    replacements: replacements.concat(before.replacements.slice(next)),
  };
}

// The time that GitHub writes at the start of a line, and a marker that the log already had. They stay
// when a hidden value looks like a part of one, such as a password that is also a date.
const NEVER_CHANGED =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z(?: |$)|\[REDACTED:[a-z-]+\]/gm;

/**
 * Hides the copies of the hidden values that are still shown. `copies` has the ones that no pattern
 * found. One that a pattern found in part becomes one replacement, with the pattern's kind.
 */
function hideCopies(
  text: string,
  { text: shownBefore, places, replacements }: HiddenSecrets,
): { text: string; copies: readonly Place[] } {
  const count = countTo();
  const values = valuesOf(text, places, count);
  if (values.length === 0) return { text: shownBefore, copies: [] };

  // No value has a line break in it, so one stands for each character that stays.
  const canChange = text.replace(NEVER_CHANGED, ({ length }) =>
    '\n'.repeat(length),
  );
  const found = findValues(text, values, count).flatMap((place) => {
    const copy = canChange.slice(place.start, place.end);
    if (!copy.includes('\n')) return place;
    return Array.from(copy.matchAll(/[^\n]+/g), ({ 0: part, index }) => {
      const start = place.start + index;
      return { ...place, start, end: start + part.length };
    });
  });
  const copies: Place[] = [];
  const output = new StepText();
  let copied = 0;
  const write = ({ start, end, shown }: Replacement) => {
    output.add(text.slice(copied, start));
    output.add(shown);
    copied = end;
  };
  let next = 0;
  // Not written yet, because the next place can touch it.
  let last: Replacement | undefined;
  for (const place of found) {
    const touched: Replacement[] = [];
    const pass = (earlier: Replacement) => {
      if (earlier.end > place.start) touched.push(earlier);
      else write(earlier);
    };
    if (last) pass(last);
    let earlier = replacements[next];
    for (; earlier && earlier.start < place.end; earlier = replacements[next]) {
      pass(earlier);
      next += 1;
    }
    const [first] = touched;
    if (!first) copies.push(place);
    const { kind } = first ?? place;
    const start = Math.min(place.start, first?.start ?? place.start);
    const end = Math.max(place.end, touched.at(-1)?.end ?? 0);
    if (first?.start === start && first.end === end) last = first;
    else {
      const shown = markLines(text.slice(start, end), kind);
      last = { start, end, kind, shown };
    }
  }

  if (last) write(last);
  replacements.slice(next).forEach(write);
  output.add(text.slice(copied));
  return { text: output.text, copies };
}

const LINE_BREAK = /[\r\n]/g;
const PIECE_CHARS = 1024 * 1024;

// One marker per line, so every later line keeps its original number (FR-004). A private key can be
// the whole log, so it goes in pieces of whole lines, and the limit stops it too.
function markLines(secret: string, kind: SecretKind): string {
  const shown = new StepText();
  let start = 0;
  while (start < secret.length) {
    LINE_BREAK.lastIndex = start + PIECE_CHARS;
    const end = LINE_BREAK.exec(secret)?.index ?? secret.length;
    shown.add(secret.slice(start, end).replace(/[^\r\n]+/g, marker(kind)));
    start = end;
  }
  return shown.text;
}
