import { cleanLine, cutAround, stripTimestamp } from '../context/select.ts';
import type { RedactedLog } from '../redaction/redact.ts';
import { DEFAULT_LINES_CHARS, jsonArrayChars, type PageLine } from './page.ts';

/** FR-006: the most matches, and the lines around each. */
export const MAX_MATCHES = 20;
export const CONTEXT_LINES = 2;

/** FR-006: the longest text. The tool's input check refuses more first. */
export const MAX_SEARCH_TEXT_CHARS = 200;

export type SearchResult = {
  /** The matches and their context, in order, without repeats. */
  lines: PageLine[];
  /** The returned matches. A context line that also matches is not here. */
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

type Match = { number: number; index: number; length: number };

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
  if (text.length === 0 || text.length > MAX_SEARCH_TEXT_CHARS) {
    // The message never repeats the text: it can hold a secret or an instruction.
    throw new RangeError(
      `The text to search for must have from 1 to ${String(MAX_SEARCH_TEXT_CHARS)} characters.`,
    );
  }
  const pattern = new RegExp(escapeForRegExp(text), 'iu');

  const { found, total } = scan(log.lines, pattern);
  const candidates = new Map(found.map((match) => [match.number, match]));

  // A line that is one of the first 20 matches keeps its match when it is cut, also when it
  // shows up as the context of an earlier match.
  const render = (number: number): PageLine => {
    const raw = log.lines[number - 1] ?? '';
    const match = candidates.get(number);
    return {
      line: number,
      text: match
        ? cutAround(stripTimestamp(raw), match.index, match.length)
        : cleanLine(raw),
    };
  };

  const shown = new Map<number, PageLine>();
  const matchingLines: number[] = [];
  const size = (lines: PageLine[], numbers: number[]) =>
    jsonArrayChars(sumOfJson(lines), lines.length) +
    jsonArrayChars(sumOfJson(numbers), numbers.length);

  for (const [position, match] of found.entries()) {
    // Only the first match may lose its context to fit.
    const radii = position === 0 ? [CONTEXT_LINES, 1, 0] : [CONTEXT_LINES];
    const radius = radii.find((around) => {
      const fresh = new Map(shown);
      const last = Math.min(log.lines.length, match.number + around);
      for (let n = Math.max(1, match.number - around); n <= last; n += 1) {
        if (!fresh.has(n)) fresh.set(n, render(n));
      }
      const numbers = [...matchingLines, match.number];
      const fits = size([...fresh.values()], numbers) <= maxChars;
      if (fits || (position === 0 && around === 0)) {
        fresh.forEach((line, n) => shown.set(n, line));
        matchingLines.push(match.number);
        return true;
      }
      return false;
    });
    if (radius === undefined) break;
  }

  return {
    lines: [...shown.values()].sort((a, b) => a.line - b.line),
    matchingLines,
    totalMatches: total,
    omittedMatches: total - matchingLines.length,
  };
}

/** Counts every match, and keeps the first 20: a big log may match on every line. */
function scan(
  lines: readonly string[],
  pattern: RegExp,
): { found: Match[]; total: number } {
  const found: Match[] = [];
  let total = 0;
  for (const [index, raw] of lines.entries()) {
    const line = stripTimestamp(raw);
    if (found.length < MAX_MATCHES) {
      const match = pattern.exec(line);
      if (match) {
        total += 1;
        found.push({
          number: index + 1,
          index: match.index,
          length: match[0].length,
        });
      }
    } else if (pattern.test(line)) {
      total += 1;
    }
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
