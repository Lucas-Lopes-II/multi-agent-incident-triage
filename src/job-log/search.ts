import { cleanLine, cutAround, stripTimestamp } from '../context/select.ts';
import type { RedactedLog } from '../redaction/redact.ts';
import { DEFAULT_LINES_CHARS, jsonArrayChars, type PageLine } from './page.ts';

/** FR-006: the most matching lines in one result. */
export const MAX_MATCHES = 20;

/** FR-006: the most lines shown before and after a match. */
export const CONTEXT_LINES = 2;

/** FR-006: the longest text to search for. The tool's input check refuses more first. */
export const MAX_SEARCH_TEXT_CHARS = 200;

export type SearchResult = {
  /** The matches and their context, in order, without repeats. Each keeps its number in the log. */
  lines: PageLine[];
  /** The numbers of the matches that are returned. A context line that also matches is not here. */
  matchingLines: number[];
  /** Every line of the log that contains the text. */
  totalMatches: number;
  /** `totalMatches` minus the matches returned: more than 0 means the caller should search for something longer. */
  omittedMatches: number;
};

export type SearchOptions = {
  /**
   * The most characters that `JSON.stringify(result.lines)` and `JSON.stringify(result.matchingLines)`
   * may take together. The caller subtracts the rest of its result from the 20,000 of NFR-003;
   * the default keeps a fixed reserve for it, as `readPage` does.
   */
  maxChars?: number;
};

type Match = { number: number; index: number; length: number };

/**
 * Searches a redacted log for a plain text, ignoring case (FR-006). Only a `RedactedLog` is
 * accepted, so the original can't be searched and the count can't reveal a redacted value
 * (FR-013, GR-001). The text is used as typed, and every special character of a regular
 * expression is escaped. The expression has the Unicode flag, because changing the case of a
 * text can change its length, and the flag keeps the match on whole characters.
 *
 * The search looks at each line without GitHub's timestamp, so a match is always visible. The
 * first 20 matches are returned with two lines around each. When they pass the size limit, the
 * result stops at the first match that does not fit with its context. The first match is the
 * exception: it is kept even when it has to lose its context lines, so a search that has
 * matches never comes back with none.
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
  let lineChars = 0;
  let numberChars = 0;

  for (const [position, match] of found.entries()) {
    // Only the first match may lose its context to fit; the others stop the result.
    const radii = position === 0 ? [CONTEXT_LINES, 1, 0] : [CONTEXT_LINES];
    let added = false;
    for (const radius of radii) {
      const from = Math.max(1, match.number - radius);
      const to = Math.min(log.lines.length, match.number + radius);
      const fresh: PageLine[] = [];
      for (let number = from; number <= to; number += 1) {
        if (!shown.has(number)) fresh.push(render(number));
      }
      const nextLineChars =
        lineChars + fresh.reduce((sum, l) => sum + JSON.stringify(l).length, 0);
      const nextNumberChars = numberChars + String(match.number).length;
      const size =
        jsonArrayChars(nextLineChars, shown.size + fresh.length) +
        jsonArrayChars(nextNumberChars, matchingLines.length + 1);
      const lastChance = position === 0 && radius === 0;
      if (size <= maxChars || lastChance) {
        for (const line of fresh) shown.set(line.line, line);
        matchingLines.push(match.number);
        lineChars = nextLineChars;
        numberChars = nextNumberChars;
        added = true;
        break;
      }
    }
    if (!added) break;
  }

  return {
    lines: [...shown.values()].sort((a, b) => a.line - b.line),
    matchingLines,
    totalMatches: total,
    omittedMatches: total - matchingLines.length,
  };
}

/** Counts every match, and keeps the position of the first 20: a big log may match on every line. */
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

function escapeForRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}
