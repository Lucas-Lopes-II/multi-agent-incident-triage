import { cleanLine } from '../context/select.ts';
import type { RedactedLog } from '../redaction/redact.ts';

/** FR-005: the most lines in one page. */
export const MAX_PAGE_LINES = 200;

/** NFR-003: the most characters in one tool result, counted on its final JSON. */
export const MAX_RESULT_CHARS = 20_000;

/**
 * Room kept for everything in the result that is not the lines: the tool's own facts
 * (`formatVersion`, `repository`, `jobId`, `totalLines`, both page starts) and the keys around
 * them. A repository name takes up to 140 characters, so the facts need about 300.
 */
export const RESULT_FACTS_RESERVE_CHARS = 1_000;

/** What the lines of a page may take in the final JSON, when the caller gives no other limit. */
export const DEFAULT_LINES_CHARS =
  MAX_RESULT_CHARS - RESULT_FACTS_RESERVE_CHARS;

/**
 * What a JSON array takes: the brackets, a comma between items, and the items themselves.
 * `itemChars` is the sum of their JSON lengths.
 */
export function jsonArrayChars(itemChars: number, items: number): number {
  return items === 0 ? 2 : itemChars + items + 1;
}

/** A line as the result shows it, like the report's evidence (plan: Logs). */
export type PageLine = { line: number; text: string };

export type LogPage = {
  /** In order, each with its number in the full log. Empty only for an empty log or a start past the end. */
  lines: PageLine[];
  totalLines: number;
  /** The first line of the page before this one, or null at the start of the log. */
  previousPageStart: number | null;
  /** The first line of the page after this one, or null at the end of the log. */
  nextPageStart: number | null;
};

export type PageOptions = {
  /** The first line (counted from 1). Without it, the last page. */
  start?: number;
  /**
   * The most characters that `JSON.stringify(page.lines)` may take. The caller subtracts the
   * rest of its result from the 20,000 of NFR-003; the default keeps a fixed reserve for it.
   */
  maxChars?: number;
};

/**
 * One page of a redacted log (FR-005). Only a `RedactedLog` is accepted, so no original text
 * can be paged (GR-001). Pages are filled line by line until 200 lines or the size limit, and
 * the previous page is measured the same way backwards, so walking through the page starts
 * shows every line. A page always has at least one line when it can: a line that is alone
 * over the limit still goes out, because the next page could not start anywhere else. The
 * cut at 2,000 characters keeps such a line under about 12,100 characters of JSON, when every
 * character is one that JSON writes with six (as `\u001f`).
 */
export function readPage(
  log: RedactedLog,
  { start, maxChars = DEFAULT_LINES_CHARS }: PageOptions = {},
): LogPage {
  if (start !== undefined && !(Number.isInteger(start) && start >= 1)) {
    // The tool's input check refuses these first; this keeps a bad call from looping.
    throw new RangeError(
      'The first line of a page must be a whole number from 1.',
    );
  }

  const totalLines = log.lines.length;
  const fits = filler(log.lines, maxChars);

  if (totalLines === 0) {
    return {
      lines: [],
      totalLines,
      previousPageStart: null,
      nextPageStart: null,
    };
  }

  // Past the end, there is nothing to show, but the last page is still one step back.
  if (start !== undefined && start > totalLines) {
    return {
      lines: [],
      totalLines,
      previousPageStart: fits.backwardFrom(totalLines).first,
      nextPageStart: null,
    };
  }

  const { first, last, lines } =
    start === undefined
      ? fits.backwardFrom(totalLines)
      : fits.forwardFrom(start);

  return {
    lines,
    totalLines,
    previousPageStart: first > 1 ? fits.backwardFrom(first - 1).first : null,
    nextPageStart: last < totalLines ? last + 1 : null,
  };
}

type Filled = { first: number; last: number; lines: PageLine[] };

function filler(redactedLines: readonly string[], maxChars: number) {
  const entry = (number: number): PageLine => ({
    line: number,
    text: cleanLine(redactedLines[number - 1] ?? ''),
  });

  // The array is "[" + entries joined by "," + "]", so the first line pays 2 and the rest 1 each.
  const cost = (line: PageLine, taken: number): number =>
    JSON.stringify(line).length + (taken === 0 ? 2 : 1);

  function forwardFrom(first: number): Filled {
    const lines: PageLine[] = [];
    let chars = 0;
    for (
      let number = first;
      number <= redactedLines.length && lines.length < MAX_PAGE_LINES;
      number += 1
    ) {
      const line = entry(number);
      const next = chars + cost(line, lines.length);
      if (lines.length > 0 && next > maxChars) break;
      chars = next;
      lines.push(line);
    }
    return { first, last: first + lines.length - 1, lines };
  }

  function backwardFrom(last: number): Filled {
    const lines: PageLine[] = [];
    let chars = 0;
    for (
      let number = last;
      number >= 1 && lines.length < MAX_PAGE_LINES;
      number -= 1
    ) {
      const line = entry(number);
      const next = chars + cost(line, lines.length);
      if (lines.length > 0 && next > maxChars) break;
      chars = next;
      lines.push(line);
    }
    lines.reverse();
    return { first: last - lines.length + 1, last, lines };
  }

  return { forwardFrom, backwardFrom };
}
