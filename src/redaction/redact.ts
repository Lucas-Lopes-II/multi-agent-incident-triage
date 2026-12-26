import { splitLines } from '../context/select.ts';
import { withoutJsonEscapes, writtenPositions } from './json-escapes.ts';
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
    let plain = withoutJsonEscapes(redacted);

    for (const pattern of SECRET_PATTERNS) {
      const result = replaceSecrets(redacted, plain, pattern);
      if (result.count > 0) {
        redacted = result.text;
        plain = withoutJsonEscapes(redacted);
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

/**
 * Looks for secrets in the plain text, without JSON escapes, so that an escaped line hides and shows
 * the same as its plain form. It replaces them in the written one, so the rest stays as it is.
 */
function replaceSecrets(
  text: string,
  plain: string,
  { kind, regex }: SecretPattern,
): { text: string; count: number } {
  // matchAll needs the global flag (g), and the indices flag (d) gives the position of the
  // `secret` group, so patterns don't have to remember either.
  const search = new RegExp(regex, [...new Set(`${regex.flags}gd`)].join(''));
  const toWritten = writtenPositions(text, plain);
  let output = '';
  let end = 0;
  let count = 0;

  for (const match of plain.matchAll(search)) {
    const [plainStart, plainEnd] = match.indices?.groups?.secret ?? [
      match.index,
      match.index + match[0].length,
    ];
    const secretStart = toWritten(plainStart);
    const secretEnd = toWritten(plainEnd);
    output +=
      text.slice(end, secretStart) +
      markLines(text.slice(secretStart, secretEnd), kind);
    end = secretEnd;
    count += 1;
  }

  return { text: output + text.slice(end), count };
}

// One marker per line, so every later line keeps its original number (FR-004).
function markLines(secret: string, kind: SecretKind): string {
  return secret.replace(/[^\r\n]+/g, marker(kind));
}
