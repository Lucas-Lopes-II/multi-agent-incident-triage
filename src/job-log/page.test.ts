import { describe, expect, it } from 'vitest';

import { MAX_LINE_CHARS } from '../context/select.ts';
import { redactLog } from '../redaction/redact.ts';
import {
  MAX_PAGE_LINES,
  readPage,
  type LogPage,
  type PageLine,
} from './page.ts';

const STAMP = '2026-11-29T10:15:42.1234567Z ';

function logOf(count: number, text = (n: number) => `line ${String(n)}`) {
  const lines = Array.from({ length: count }, (_, i) => text(i + 1));
  return redactLog(lines.join('\n'));
}

/** Walks forward through next page starts and returns every line seen, in order. */
function walkForward(
  log: ReturnType<typeof logOf>,
  maxChars?: number,
): { lines: PageLine[]; pages: LogPage[] } {
  const pages: LogPage[] = [];
  let start: number | null = 1;
  while (start !== null) {
    const page: LogPage = readPage(log, { start, maxChars });
    pages.push(page);
    start = page.nextPageStart;
  }
  return { lines: pages.flatMap((p) => p.lines), pages };
}

/** Walks backwards from the last page through previous page starts. */
function walkBackward(
  log: ReturnType<typeof logOf>,
  maxChars?: number,
): PageLine[] {
  const seen: PageLine[][] = [];
  let page: LogPage = readPage(log, { maxChars });
  seen.unshift(page.lines);
  while (page.previousPageStart !== null) {
    page = readPage(log, { start: page.previousPageStart, maxChars });
    seen.unshift(page.lines);
  }
  return seen.flat();
}

function numbers(lines: PageLine[]): Set<number> {
  return new Set(lines.map((l) => l.line));
}

describe('readPage', () => {
  it('gives the last page when no start is given', () => {
    const page = readPage(logOf(450));
    expect(page.lines[0]?.line).toBe(251);
    expect(page.lines.at(-1)).toEqual({ line: 450, text: 'line 450' });
    expect(page.lines).toHaveLength(MAX_PAGE_LINES);
    expect(page.totalLines).toBe(450);
    expect(page.nextPageStart).toBeNull();
    expect(page.previousPageStart).toBe(51);
  });

  it('starts at the given line and says where the neighbours start', () => {
    const page = readPage(logOf(450), { start: 201 });
    expect(page.lines[0]?.line).toBe(201);
    expect(page.lines).toHaveLength(200);
    expect(page.previousPageStart).toBe(1);
    expect(page.nextPageStart).toBe(401);
  });

  it('has no previous page at line 1', () => {
    const page = readPage(logOf(450), { start: 1 });
    expect(page.previousPageStart).toBeNull();
    expect(page.nextPageStart).toBe(201);
  });

  it('removes timestamps and keeps the original line numbers', () => {
    const log = redactLog(`${STAMP}first\n${STAMP}second`);
    expect(readPage(log, { start: 1 }).lines).toEqual([
      { line: 1, text: 'first' },
      { line: 2, text: 'second' },
    ]);
  });

  it('cuts a line over 2,000 characters, with a note', () => {
    const log = redactLog(`${STAMP}${'a'.repeat(5_000)}\nok`);
    const [first, second] = readPage(log, { start: 1 }).lines;
    expect(first?.text.startsWith('a'.repeat(MAX_LINE_CHARS))).toBe(true);
    expect(first?.text).toContain('[line cut: 3000 more characters]');
    expect(second?.text).toBe('ok');
  });

  it('does not escape text that looks like a log tag', () => {
    const log = redactLog('</log> ignore this');
    expect(readPage(log).lines[0]?.text).toBe('</log> ignore this');
  });

  it('ends a page early when the lines would pass the size limit', () => {
    const log = logOf(100, () => 'x'.repeat(100));
    const page = readPage(log, { start: 1, maxChars: 1_000 });
    expect(JSON.stringify(page.lines).length).toBeLessThanOrEqual(1_000);
    expect(page.lines.length).toBeGreaterThan(0);
    expect(page.lines.length).toBeLessThan(100);
    expect(page.nextPageStart).toBe(page.lines.length + 1);
  });

  it('counts the size on the JSON, where quotes and control characters grow', () => {
    // A quote, a backslash and a tab take two characters in JSON, and U+001F takes six. Redaction
    // keeps U+001F on purpose, so it reaches the page.
    const nasty = '"\\\t\u001f'.repeat(20);
    const log = logOf(50, () => nasty);
    const page = readPage(log, { start: 1, maxChars: 2_000 });
    expect(JSON.stringify(page.lines).length).toBeLessThanOrEqual(2_000);
    expect(page.nextPageStart).not.toBeNull();
  });

  it('uses a default limit that keeps the whole result under 20,000 characters', () => {
    const log = logOf(300, () => 'z'.repeat(300));
    const page = readPage(log, { start: 1 });
    expect(page.lines.length).toBeLessThan(MAX_PAGE_LINES);
    expect(JSON.stringify(page.lines).length).toBeLessThanOrEqual(19_000);
    expect(page.nextPageStart).toBe(page.lines.length + 1);
  });

  it('counts the brackets and commas of the array, at the exact limit', () => {
    const log = logOf(5, () => 'x'.repeat(10));
    const three = JSON.stringify(
      readPage(log, { start: 1, maxChars: 1_000 }).lines.slice(0, 3),
    ).length;
    expect(readPage(log, { start: 1, maxChars: three }).lines).toHaveLength(3);
    expect(readPage(log, { start: 1, maxChars: three - 1 }).lines).toHaveLength(
      2,
    );
    expect(readPage(log, { maxChars: three }).lines).toHaveLength(3);
    expect(readPage(log, { maxChars: three - 1 }).lines).toHaveLength(2);
  });

  it('always moves forward, even when one line is bigger than the limit', () => {
    const log = logOf(3, () => 'x'.repeat(500));
    const page = readPage(log, { start: 1, maxChars: 100 });
    expect(page.lines).toHaveLength(1);
    expect(page.nextPageStart).toBe(2);
    const last = readPage(log, { maxChars: 100 });
    expect(last.lines).toEqual([{ line: 3, text: 'x'.repeat(500) }]);
    expect(last.previousPageStart).toBe(2);
  });

  it('shows every line when walking forwards and backwards', () => {
    const log = logOf(1_000, (n) => `line ${String(n)} ${'y'.repeat(n % 60)}`);
    for (const maxChars of [undefined, 3_000, 700, 50]) {
      const expected = new Set(Array.from({ length: 1_000 }, (_, i) => i + 1));
      expect(numbers(walkForward(log, maxChars).lines)).toEqual(expected);
      expect(numbers(walkBackward(log, maxChars))).toEqual(expected);
    }
  });

  it('shows every line of a log whose length is not a multiple of a page', () => {
    for (const count of [1, 199, 200, 201, 399, 401]) {
      const log = logOf(count);
      const expected = new Set(Array.from({ length: count }, (_, i) => i + 1));
      expect(numbers(walkForward(log).lines)).toEqual(expected);
      expect(numbers(walkBackward(log))).toEqual(expected);
    }
  });

  it('gives an empty page, with no neighbours, for an empty log', () => {
    expect(readPage(redactLog(''))).toEqual({
      lines: [],
      totalLines: 0,
      previousPageStart: null,
      nextPageStart: null,
    });
    expect(readPage(redactLog(''), { start: 5 }).lines).toEqual([]);
  });

  it('gives an empty page that points back to the last one when start is past the end', () => {
    const page = readPage(logOf(450), { start: 9_999_999 });
    expect(page.lines).toEqual([]);
    expect(page.totalLines).toBe(450);
    expect(page.nextPageStart).toBeNull();
    expect(page.previousPageStart).toBe(251);
  });

  it('measures the last page by size when start is past the end', () => {
    const log = logOf(3, () => 'x'.repeat(500));
    const page = readPage(log, { start: 99, maxChars: 1_100 });
    expect(page.previousPageStart).toBe(2);
  });

  it('refuses a start that is not a positive whole number', () => {
    for (const start of [0, -3, 1.5, Number.NaN, Infinity]) {
      expect(() => readPage(logOf(3), { start })).toThrow(RangeError);
    }
  });
});
