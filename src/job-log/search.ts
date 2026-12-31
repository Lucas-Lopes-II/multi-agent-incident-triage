import { cleanLine, cutAround, stripTimestamp } from '../context/select.ts';
import type { RedactedLog } from '../redaction/redact.ts';
import { DEFAULT_LINES_CHARS, jsonArrayChars, type PageLine } from './page.ts';

/** FR-006: the most matches, and the lines around each. */
export const MAX_MATCHES = 20;
export const CONTEXT_LINES = 2;

/** FR-006: the longest text, in Unicode code points. The tool's input check refuses more first. */
export const MAX_SEARCH_TEXT_CHARS = 200;

export type SearchResult = {
  /** The matches and their context, in order, without repeats. */
  lines: PageLine[];
  /** The returned matches. A context line that matches but was not returned is not here. */
  matchingLines: number[];
  /** Every line of the log that contains the text. */
  totalMatches: number;
  /** More than 0 means the caller should search for something longer. */
  omittedMatches: number;
};

export type SearchOptions = {
  /** The most characters of `JSON.stringify` of `lines` and `matchingLines` together. */
  maxChars?: number;
};

/**
 * Searches a redacted log for a plain text, ignoring case (FR-006). Only a `RedactedLog` is
 * accepted, so the count can't reveal a redacted value (FR-013). Every special character is
 * escaped, and the Unicode flag keeps a match on whole characters when the case changes the
 * length of a text. Lines are searched without GitHub's timestamp, so a match is visible.
 *
 * At the size limit the result stops at the first match that does not fit with its context.
 * The first match drops its context lines instead, so a search with matches is never empty.
 */
export function searchLog(
  log: RedactedLog,
  text: string,
  { maxChars = DEFAULT_LINES_CHARS }: SearchOptions = {},
): SearchResult {
  // `.length` counts UTF-16 units, so 101 emoji would pass the schema and fail here.
  const characters = Array.from(text).length;
  if (characters === 0 || characters > MAX_SEARCH_TEXT_CHARS) {
    // The message never repeats the text: it can hold a secret or an instruction.
    throw new RangeError(
      `The text to search for must have from 1 to ${String(MAX_SEARCH_TEXT_CHARS)} characters.`,
    );
  }
  const pattern = new RegExp(escapeForRegExp(text), 'iu');

  const { found, total } = scan(log.lines, pattern);

  // A line that contains the text keeps its match when it is cut, also when it is only context.
  const render = (number: number): PageLine => {
    const raw = log.lines[number - 1] ?? '';
    const clean = stripTimestamp(raw);
    const match = pattern.exec(clean);
    return {
      line: number,
      text: match
        ? cutAround(clean, match.index, match[0].length)
        : cleanLine(raw),
    };
  };

  const fits = (lines: Map<number, PageLine>, numbers: number[]) =>
    jsonArrayChars(sumOfJson([...lines.values()]), lines.size) +
      jsonArrayChars(sumOfJson(numbers), numbers.length) <=
    maxChars;

  /** The lines shown so far, plus `around` lines each side of a match. */
  const withContext = (
    shown: Map<number, PageLine>,
    match: number,
    around: number,
  ) => {
    const next = new Map(shown);
    const last = Math.min(log.lines.length, match + around);
    for (let n = Math.max(1, match - around); n <= last; n += 1) {
      if (!next.has(n)) next.set(n, render(n));
    }
    return next;
  };

  let shown = new Map<number, PageLine>();
  const matchingLines: number[] = [];

  for (const [position, match] of found.entries()) {
    const numbers = [...matchingLines, match];
    // Only the first match may lose its context to fit, down to the bare line, which always
    // stays: a search that has matches is never empty.
    const radii = position === 0 ? [CONTEXT_LINES, 1] : [CONTEXT_LINES];
    const options = radii.map((around) => withContext(shown, match, around));
    const next =
      options.find((lines) => fits(lines, numbers)) ??
      (position === 0 ? withContext(shown, match, 0) : undefined);
    if (!next) break;
    shown = next;
    matchingLines.push(match);
  }

  return {
    // Every line added is after the ones before it, so the map is already in order.
    lines: [...shown.values()],
    matchingLines,
    totalMatches: total,
    omittedMatches: total - matchingLines.length,
  };
}

/** Counts every match, and keeps the first 20: a big log may match on every line. */
function scan(
  lines: readonly string[],
  pattern: RegExp,
): { found: number[]; total: number } {
  const found: number[] = [];
  let total = 0;
  for (const [index, raw] of lines.entries()) {
    if (!pattern.test(stripTimestamp(raw))) continue;
    total += 1;
    if (found.length < MAX_MATCHES) found.push(index + 1);
  }
  return { found, total };
}

function sumOfJson(items: unknown[]): number {
  return items.reduce<number>(
    (sum, item) => sum + JSON.stringify(item).length,
    0,
  );
}

function escapeForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}
