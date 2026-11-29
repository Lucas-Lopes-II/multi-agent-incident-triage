/** The most log text the model sees in one call, counted on the formatted text (NFR-004). */
export const CONTEXT_BUDGET_CHARS = 80_000;

/**
 * Longer lines are cut, so one minified bundle or base64 blob can't push every other line out
 * of the budget. Error messages put what matters first, so the start of the line is kept.
 */
export const MAX_LINE_CHARS = 2_000;

export type LineRange = { from: number; to: number };

export type SelectedContext = {
  /** What the model sees: one line per log line, as "<number><tab><text>". */
  text: string;
  /** The original line numbers the model sees. One range for now; spec 002 may send several. */
  linesSeen: LineRange[];
  totalLines: number;
};

// GitHub Actions starts every line with a timestamp like "2026-11-28T10:15:42.1234567Z ".
const ACTIONS_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;

// Color codes (CSI sequences) and terminal links (OSC sequences). Both start with the ESC
// control character, which is why the control-character lint rule is off here.
// eslint-disable-next-line no-control-regex
const ANSI_CODES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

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
  let size = 0;

  // From the end backwards, formatting only the lines that are kept: a 50 MB log has far more
  // lines than the budget holds.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const formatted = formatLine(index + 1, lines[index] ?? '');
    const added = formatted.length + (kept.length > 0 ? 1 : 0);
    if (size + added > CONTEXT_BUDGET_CHARS) {
      break;
    }
    kept.push(formatted);
    size += added;
  }

  const firstKept = lines.length - kept.length + 1;
  return {
    text: kept.reverse().join('\n'),
    linesSeen: kept.length > 0 ? [{ from: firstKept, to: lines.length }] : [],
    totalLines: lines.length,
  };
}

function formatLine(number: number, line: string): string {
  const clean = line.replace(ACTIONS_TIMESTAMP, '').replace(ANSI_CODES, '');
  return `${String(number)}\t${capLine(clean)}`;
}

function capLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) {
    return line;
  }
  const leftOut = line.length - MAX_LINE_CHARS;
  return `${line.slice(0, MAX_LINE_CHARS)}… [line cut: ${String(leftOut)} more characters]`;
}
