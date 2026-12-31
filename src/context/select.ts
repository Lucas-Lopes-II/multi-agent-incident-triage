/** The most log text the model sees in one call, counted on the formatted text (NFR-004). */
export const CONTEXT_BUDGET_CHARS = 80_000;

/**
 * The same limit in bytes. A token covers at least one byte, so this keeps the request under the
 * 100,000 tokens where the model's price goes up, whatever the log holds (NFR-002, NFR-004).
 */
export const CONTEXT_BUDGET_BYTES = 85_000;

/**
 * Longer lines are cut, so one minified bundle or base64 blob can't push every other line out
 * of the budget. Error messages put what matters first, so the start of the line is kept.
 */
export const MAX_LINE_CHARS = 2_000;

export type LineRange = { from: number; to: number };

export type SelectedContext = {
  /**
   * What the model sees: one line per log line, as "<number><tab><text>", with anything that
   * looks like our <log> tags escaped.
   */
  text: string;
  /** The original line numbers the model sees. One range for now; spec 002 may send several. */
  linesSeen: LineRange[];
  totalLines: number;
};

// GitHub Actions starts every line with a timestamp like "2026-11-28T10:15:42.1234567Z ".
const ACTIONS_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;

/**
 * Splits a log into lines the way editors number them, so "line 412" means the same thing in
 * the report and in the file (FR-004).
 */
export function splitLines(log: string): string[] {
  const lines = log.split(/\r?\n/);
  if (lines.at(-1) === '') {
    lines.pop();
  }
  return lines;
}

/** Keeps the last lines of the log that fit in the context budget (FR-011). */
export function selectContext(log: string): SelectedContext {
  const lines = splitLines(log);
  const kept: string[] = [];
  let chars = 0;
  let bytes = 0;

  // From the end backwards, formatting only the lines that are kept: a 50 MB log has far more
  // lines than the budget holds.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const formatted = formatLine(index + 1, lines[index] ?? '');
    const lineBreak = kept.length > 0 ? 1 : 0;
    chars += formatted.length + lineBreak;
    bytes += Buffer.byteLength(formatted) + lineBreak;
    if (chars > CONTEXT_BUDGET_CHARS || bytes > CONTEXT_BUDGET_BYTES) {
      break;
    }
    kept.push(formatted);
  }

  const firstKept = lines.length - kept.length + 1;
  return {
    text: kept.reverse().join('\n'),
    linesSeen: kept.length > 0 ? [{ from: firstKept, to: lines.length }] : [],
    totalLines: lines.length,
  };
}

/**
 * A line without GitHub's timestamp, cut at the limit with a note (spec 002, FR-014). The
 * context of spec 001 and the pages of spec 002 both use it, so they shorten a line the same way.
 */
export function cleanLine(line: string): string {
  return capLine(stripTimestamp(line));
}

export function stripTimestamp(line: string): string {
  return line.replace(ACTIONS_TIMESTAMP, '');
}

/**
 * Like `cleanLine`, for a line without its timestamp, but the part kept contains the match
 * (FR-014). A match inside the first 2,000 characters keeps the start of the line. Any other
 * gets a window around it, with a note for each side that is cut.
 */
export function cutAround(
  line: string,
  matchStart: number,
  matchLength: number,
): string {
  if (matchStart + matchLength <= MAX_LINE_CHARS) {
    return capLine(line);
  }
  const room = Math.max(0, MAX_LINE_CHARS - matchLength);
  let start = Math.min(
    Math.max(0, matchStart - Math.floor(room / 2)),
    Math.max(0, line.length - MAX_LINE_CHARS),
  );
  // The match starts on a whole character, so only the edges of the window can split an emoji.
  if (/[\uDC00-\uDFFF]/.test(line.charAt(start))) {
    start += 1;
  }
  let end = Math.min(line.length, start + MAX_LINE_CHARS);
  if (end < line.length && /[\uD800-\uDBFF]/.test(line.charAt(end - 1))) {
    end -= 1;
  }
  const before =
    start > 0 ? `[line cut: ${String(start)} characters before] …` : '';
  const after =
    end < line.length
      ? `… [line cut: ${String(line.length - end)} more characters]`
      : '';
  return `${before}${line.slice(start, end)}${after}`;
}

function formatLine(number: number, line: string): string {
  return `${String(number)}\t${escapeLogTags(cleanLine(line))}`;
}

/** The first `max` characters, without half of an emoji at the end. */
export function sliceWhole(text: string, max: number): string {
  // An emoji takes two characters here, and half of one is not valid text.
  const cutsAnEmoji =
    text.length > max && /[\uD800-\uDBFF]/.test(text.charAt(max - 1));
  return text.slice(0, cutsAnEmoji ? max - 1 : max);
}

function capLine(line: string): string {
  return keepStart(line, MAX_LINE_CHARS, 'line');
}

/**
 * The first `max` characters of a text, without half of an emoji, and a note of how many are
 * missing. A text of the log is a `line`, and any other text a `text` (spec 002, FR-007).
 */
export function keepStart(
  text: string,
  max: number,
  kind: 'line' | 'text',
): string {
  if (text.length <= max) {
    return text;
  }
  const kept = sliceWhole(text, max);
  return `${kept}… [${kind} cut: ${String(text.length - kept.length)} more characters]`;
}

// A log line that looks like one of our tags could end the log early and pose as instructions
// (GR-005). It happens here, before the budget is counted, because it makes the text longer
// (NFR-004). Only the text sent changes: evidence is quoted from the redacted log itself.
function escapeLogTags(text: string): string {
  return text.replace(/<(\/?log\b)/gi, '&lt;$1');
}
