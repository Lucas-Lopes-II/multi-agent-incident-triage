import { splitLines } from '../context/select.ts';
import { findValues, type Place } from './find-values.ts';
import { type HiddenPlace, valuesOf } from './hidden-values.ts';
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

// Each one is made once, because a log can have millions of secrets.
const MARKERS: Partial<Record<SecretKind, string>> = {};

export function marker(kind: SecretKind): string {
  return (MARKERS[kind] ??= `[REDACTED:${kind}]`);
}

/**
 * Replaces every secret with a marker that names its kind, keeping the number of lines. Color
 * codes and invisible characters are removed first: one inside a secret, or between a name and its
 * value, would hide the secret. A value that a pattern hides is then hidden on every other line too.
 * It returns the whole redacted text or throws a RedactionError: never a partial result.
 */
export function redact(text: string): RedactionResult {
  try {
    const counts: Partial<Record<SecretKind, number>> = {};
    const original = removeHiddenCharacters(text);
    const hidden = hideSecrets(original);
    const { text: redacted, copies } = hideCopies(original, hidden);
    for (const { kind } of [...hidden.places, ...copies]) {
      counts[kind] = (counts[kind] ?? 0) + 1;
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
  { kind, regex }: SecretPattern,
): HiddenSecrets {
  const { text } = before;
  const added: (Replacement & HiddenPlace)[] = [];
  const replacements: Replacement[] = [];
  let output = '';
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

  // Not matchAll, which builds the pattern again on each call.
  regex.lastIndex = 0;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    const secret = match.groups?.secret ?? match[0];
    const secretEnd = regex.lastIndex;
    const secretStart = secretEnd - secret.length;

    let earlier = before.replacements[next];
    while (earlier && endOf(earlier) <= secretStart) {
      replacements.push(earlier);
      earlier = pass(earlier);
    }
    // The markers that the secret touches become a part of the new replacement. They are taken whole,
    // because a header hides only the first line of a private key's marker.
    let from = secretStart;
    let to = secretEnd;
    const shiftBefore = shift;
    while (earlier && startOf(earlier) < secretEnd) {
      from = Math.min(from, startOf(earlier));
      to = Math.max(to, endOf(earlier));
      earlier = pass(earlier);
    }

    const shown =
      text.slice(from, secretStart) +
      show(secret, kind) +
      text.slice(secretEnd, to);
    output += text.slice(end, from) + shown;
    end = to;
    const start = from + shiftBefore;
    const quoted = match.groups?.quote !== undefined;
    const replacement = { start, end: to + shift, kind, shown, quoted };
    added.push(replacement);
    replacements.push(replacement);
  }
  if (added.length === 0) return before;

  return {
    text: output + text.slice(end),
    places: before.places.concat(added),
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
  const values = valuesOf(text, places);
  if (values.length === 0) return { text: shownBefore, copies: [] };

  // No value has a line break in it, so one stands for each character that stays.
  const canChange = text.replace(NEVER_CHANGED, ({ length }) =>
    '\n'.repeat(length),
  );
  const found = findValues(text, values).flatMap((place) => {
    const copy = canChange.slice(place.start, place.end);
    if (!copy.includes('\n')) return [place];
    return Array.from(copy.matchAll(/[^\n]+/g), ({ 0: part, index }) => {
      const start = place.start + index;
      return { ...place, start, end: start + part.length };
    });
  });
  const copies: Place[] = [];
  const all: Replacement[] = [];
  let next = 0;
  for (const place of found) {
    let earlier = replacements[next];
    for (; earlier && earlier.start < place.end; earlier = replacements[next]) {
      all.push(earlier);
      next += 1;
    }
    let from = all.length;
    while ((all[from - 1]?.end ?? 0) > place.start) from -= 1;
    const touched = all.splice(from);
    const [first] = touched;
    if (!first) copies.push(place);
    const { kind } = first ?? place;
    const start = Math.min(place.start, first?.start ?? place.start);
    const end = Math.max(place.end, touched.at(-1)?.end ?? 0);
    if (first?.start === start && first.end === end) all.push(first);
    else {
      const shown = show(text.slice(start, end), kind);
      all.push({ start, end, kind, shown });
    }
  }

  let output = '';
  let copied = 0;
  for (const { start, end, shown } of all.concat(replacements.slice(next))) {
    output += text.slice(copied, start) + shown;
    copied = end;
  }
  return { text: output + text.slice(copied), copies };
}

// One marker per line, so every later line keeps its original number (FR-004).
function show(secret: string, kind: SecretKind): string {
  if (!/[\r\n]/.test(secret)) return marker(kind);
  return secret.replace(/[^\r\n]+/g, marker(kind));
}
