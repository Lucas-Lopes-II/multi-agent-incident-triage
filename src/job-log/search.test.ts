import { describe, expect, it } from 'vitest';

import { MAX_LINE_CHARS } from '../context/select.ts';
import { redactLog } from '../redaction/redact.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { MAX_PAGE_LINES, MAX_RESULT_CHARS } from './page.ts';
import {
  CONTEXT_LINES,
  MAX_MATCHES,
  MAX_SEARCH_TEXT_CHARS,
  searchLog,
  type SearchResult,
} from './search.ts';

const STAMP = '2026-11-29T10:15:42.1234567Z ';

function logOf(lines: string[]) {
  return redactLog(lines.join('\n'));
}

/** `count` quiet lines, with the given text on the given line numbers. */
function logWith(count: number, at: Record<number, string>) {
  return logOf(
    Array.from(
      { length: count },
      (_, i) => at[i + 1] ?? `quiet ${String(i + 1)}`,
    ),
  );
}

const numbers = (result: SearchResult) => result.lines.map((l) => l.line);

/** What the tool puts in the final JSON for these parts. */
const jsonChars = (result: SearchResult) =>
  JSON.stringify(result.lines).length +
  JSON.stringify(result.matchingLines).length;

describe('searchLog', () => {
  it('scenario: finds a line, ignoring case, with two lines around it', () => {
    const log = logWith(20, { 10: 'npm ERR! code E404' });
    const result = searchLog(log, 'npm err!');
    expect(result.matchingLines).toEqual([10]);
    expect(result.totalMatches).toBe(1);
    expect(result.omittedMatches).toBe(0);
    expect(result.lines).toEqual([
      { line: 8, text: 'quiet 8' },
      { line: 9, text: 'quiet 9' },
      { line: 10, text: 'npm ERR! code E404' },
      { line: 11, text: 'quiet 11' },
      { line: 12, text: 'quiet 12' },
    ]);
    expect(CONTEXT_LINES).toBe(2);
  });

  it('gives only the lines that exist at the start and the end of the log', () => {
    const log = logWith(10, { 1: 'boom', 10: 'boom' });
    const result = searchLog(log, 'BOOM');
    expect(numbers(result)).toEqual([1, 2, 3, 8, 9, 10]);
    expect(result.matchingLines).toEqual([1, 10]);
  });

  it('lists overlapping context once, in order', () => {
    const log = logWith(20, { 5: 'x fail', 7: 'x fail', 8: 'x fail' });
    const result = searchLog(log, 'fail');
    expect(numbers(result)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    expect(result.matchingLines).toEqual([5, 7, 8]);
  });

  it('returns the first 20 matches and the total', () => {
    const log = logOf(Array.from({ length: 100 }, () => 'error here'));
    const result = searchLog(log, 'error');
    expect(result.matchingLines).toEqual(
      Array.from({ length: MAX_MATCHES }, (_, i) => i + 1),
    );
    expect(result.totalMatches).toBe(100);
    expect(result.omittedMatches).toBe(80);
    expect(numbers(result).at(-1)).toBe(22);
  });

  it('shows a context line that matches past the last returned match, but does not list it', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `q${String(i)}`);
    for (let n = 1; n <= 20; n += 1) lines[n * 1 - 1] = 'hit';
    lines[20] = 'hit';
    const result = searchLog(logOf(lines), 'hit');
    expect(result.matchingLines).toHaveLength(MAX_MATCHES);
    expect(result.matchingLines).not.toContain(21);
    expect(numbers(result)).toContain(21);
    expect(result.totalMatches).toBe(21);
    expect(result.omittedMatches).toBe(1);
  });

  it('treats special characters as plain text', () => {
    const log = logOf(['a.c', 'abc', 'x(y)', '[z]', 'a+b', 'a\\b', '$1^']);
    expect(searchLog(log, 'a.c').matchingLines).toEqual([1]);
    expect(searchLog(log, '.*').totalMatches).toBe(0);
    expect(searchLog(log, '(y)').matchingLines).toEqual([3]);
    expect(searchLog(log, '[z]').matchingLines).toEqual([4]);
    expect(searchLog(log, 'a+b').matchingLines).toEqual([5]);
    expect(searchLog(log, 'a\\b').matchingLines).toEqual([6]);
    expect(searchLog(log, '$1^').matchingLines).toEqual([7]);
    expect(searchLog(log, '(?<n>').totalMatches).toBe(0);
    expect(searchLog(log, '\\').matchingLines).toEqual([6]);
  });

  it('ignores case for text that is not English', () => {
    const log = logOf(['ÉCHEC du build', 'Straße', 'Ω done']);
    expect(searchLog(log, 'échec').matchingLines).toEqual([1]);
    expect(searchLog(log, 'STRASSE').totalMatches).toBe(0);
    expect(searchLog(log, 'ω').matchingLines).toEqual([3]);
  });

  it('searches the line without its timestamp, so a match is always visible', () => {
    const log = logOf([`${STAMP}hello`, `${STAMP}world`]);
    expect(searchLog(log, '2026-11-29').totalMatches).toBe(0);
    expect(searchLog(log, 'Z h').totalMatches).toBe(0);
    const result = searchLog(log, 'hello');
    expect(result.lines[0]).toEqual({ line: 1, text: 'hello' });
  });

  it('works on the redacted log, so a secret cannot be found', () => {
    const token = fakeSecrets.githubToken();
    const log = logOf([`using ${token} now`, 'next']);
    expect(searchLog(log, token).totalMatches).toBe(0);
    expect(searchLog(log, token.slice(0, 12)).totalMatches).toBe(0);
    expect(searchLog(log, 'using').totalMatches).toBe(1);
  });

  it('gives an empty result when nothing matches, and for an empty log', () => {
    const none = searchLog(logWith(5, {}), 'zzz');
    expect(none).toEqual({
      lines: [],
      matchingLines: [],
      totalMatches: 0,
      omittedMatches: 0,
    });
    expect(searchLog(redactLog(''), 'a').totalMatches).toBe(0);
  });

  it('refuses an empty text and a text over 200 characters, without repeating it', () => {
    const log = logWith(3, {});
    expect(() => searchLog(log, '')).toThrow(RangeError);
    const long = 'SECRET-LOOKING-'.repeat(20);
    expect(long.length).toBeGreaterThan(MAX_SEARCH_TEXT_CHARS);
    let message = '';
    try {
      searchLog(log, long);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('SECRET');
    expect(() => searchLog(log, 'a'.repeat(200))).not.toThrow();
    expect(() => searchLog(log, 'a'.repeat(201))).toThrow(RangeError);
  });

  it('uses the text as typed, without trimming', () => {
    const log = logOf(['ab', 'a b', ' ']);
    expect(searchLog(log, ' ').matchingLines).toEqual([2, 3]);
    expect(searchLog(log, 'a ').matchingLines).toEqual([2]);
  });

  describe('size limit', () => {
    it('returns fewer matches and says how many were left out', () => {
      const log = logOf(
        Array.from(
          { length: 200 },
          (_, i) => `hit ${String(i)} ${'x'.repeat(200)}`,
        ),
      );
      const result = searchLog(log, 'hit', { maxChars: 3_000 });
      expect(jsonChars(result)).toBeLessThanOrEqual(3_000);
      expect(result.matchingLines.length).toBeGreaterThan(0);
      expect(result.matchingLines.length).toBeLessThan(MAX_MATCHES);
      expect(result.totalMatches).toBe(200);
      expect(result.omittedMatches).toBe(200 - result.matchingLines.length);
    });

    it('stops at the first match that does not fit, and does not skip to a later one', () => {
      const lines = Array.from({ length: 60 }, () => 'q');
      lines[0] = 'hit';
      lines[19] = `hit ${'x'.repeat(2_000)}`;
      lines[39] = 'hit';
      const result = searchLog(logOf(lines), 'hit', { maxChars: 1_000 });
      expect(result.matchingLines).toEqual([1]);
      expect(result.omittedMatches).toBe(2);
    });

    it('counts the size on the final JSON, at the exact limit', () => {
      const log = logWith(30, { 5: 'hit', 25: 'hit' });
      const both = searchLog(log, 'hit');
      const exact = jsonChars(both);
      expect(searchLog(log, 'hit', { maxChars: exact }).matchingLines).toEqual([
        5, 25,
      ]);
      expect(
        searchLog(log, 'hit', { maxChars: exact - 1 }).matchingLines,
      ).toEqual([5]);
    });

    it('keeps the matching line and drops context when the first match does not fit with it', () => {
      const log = logOf([
        ...Array.from({ length: 5 }, () => 'c'.repeat(300)),
        'hit',
        ...Array.from({ length: 5 }, () => 'c'.repeat(300)),
      ]);
      const full = searchLog(log, 'hit');
      expect(full.lines).toHaveLength(5);
      const limit = jsonChars(full) - 1;
      const result = searchLog(log, 'hit', { maxChars: limit });
      expect(result.matchingLines).toEqual([6]);
      expect(result.lines.some((l) => l.line === 6)).toBe(true);
      expect(result.lines.length).toBeLessThan(5);
      expect(jsonChars(result)).toBeLessThanOrEqual(limit);
    });

    it('never comes back empty when something matches, whatever the limit', () => {
      const log = logOf(['q', `hit ${'y'.repeat(1_500)}`, 'q']);
      const result = searchLog(log, 'hit', { maxChars: 10 });
      expect(result.matchingLines).toEqual([2]);
      expect(result.lines.map((l) => l.line)).toEqual([2]);
    });

    it('keeps the default result under 20,000 characters with room for the facts', () => {
      const log = logOf(
        Array.from({ length: 100 }, () => `hit ${'a\u001f"'.repeat(2_000)}`),
      );
      const result = searchLog(log, 'hit');
      expect(jsonChars(result)).toBeLessThan(MAX_RESULT_CHARS - 500);
      expect(result.matchingLines.length).toBeGreaterThan(0);
    });
  });

  describe('long lines', () => {
    it('keeps the start of a line when the match is inside the first 2,000 characters', () => {
      const log = logOf([`${STAMP}needle ${'a'.repeat(5_000)}`]);
      const text = searchLog(log, 'needle').lines[0]?.text ?? '';
      expect(text.startsWith('needle aaa')).toBe(true);
      expect(text).toContain('more characters]');
      expect(text).not.toContain('characters before]');
    });

    it('keeps a match that lies past the cut point, and says text is missing on both sides', () => {
      const line = `${'a'.repeat(4_000)}NEEDLE${'b'.repeat(4_000)}`;
      const text = searchLog(logOf([line]), 'needle').lines[0]?.text ?? '';
      expect(text).toContain('NEEDLE');
      expect(text).toMatch(/^\[line cut: \d+ characters before\] …/);
      expect(text).toMatch(/… \[line cut: \d+ more characters\]$/);
      const kept = text
        .replace(/^\[line cut: \d+ characters before\] …/, '')
        .replace(/… \[line cut: \d+ more characters\]$/, '');
      expect(kept).toHaveLength(MAX_LINE_CHARS);
      const before = Number(
        /before\b/.exec(text) && /(\d+) characters before/.exec(text)?.[1],
      );
      const after = Number(/(\d+) more characters/.exec(text)?.[1]);
      expect(before + kept.length + after).toBe(line.length);
    });

    it('keeps a match at the very end of a long line, with a note only before it', () => {
      const line = `${'a'.repeat(6_000)}the end NEEDLE`;
      const text = searchLog(logOf([line]), 'NEEDLE').lines[0]?.text ?? '';
      expect(text.endsWith('NEEDLE')).toBe(true);
      expect(text).toMatch(/^\[line cut: 4014 characters before\] …/);
      expect(text).not.toContain('more characters]');
    });

    it('keeps a match that is as long as the text allows, just past the cut point', () => {
      const needle = 'N'.repeat(MAX_SEARCH_TEXT_CHARS);
      const line = `${'a'.repeat(1_950)}${needle}${'b'.repeat(500)}`;
      const text = searchLog(logOf([line]), needle).lines[0]?.text ?? '';
      expect(text).toContain(needle);
    });

    it('keeps a match that ends exactly at the limit, and one that ends just past it', () => {
      const at = (end: number) => `${'a'.repeat(end - 3)}XYZ${'b'.repeat(500)}`;
      const inside = searchLog(logOf([at(MAX_LINE_CHARS)]), 'xyz').lines[0]
        ?.text;
      const past = searchLog(logOf([at(MAX_LINE_CHARS + 1)]), 'xyz').lines[0]
        ?.text;
      expect(inside).toContain('XYZ');
      expect(past).toContain('XYZ');
    });

    it('keeps the first match when a long line has several', () => {
      const line = `${'a'.repeat(3_000)}FIRST${'b'.repeat(3_000)}SECOND`;
      const text = searchLog(logOf([line]), 'first').lines[0]?.text ?? '';
      expect(text).toContain('FIRST');
      expect(text).not.toContain('SECOND');
    });

    it('does not cut an emoji in half at either edge of the window', () => {
      for (let pad = 3_990; pad < 4_010; pad += 1) {
        const line = `${'😀'.repeat(Math.ceil(pad / 2))}${'a'.repeat(pad % 2)}NEEDLE${'😀'.repeat(2_500)}`;
        const text = searchLog(logOf([line]), 'needle').lines[0]?.text ?? '';
        expect(text).toContain('NEEDLE');
        expect(text.isWellFormed()).toBe(true);
      }
    });

    it('cuts a context line like a page does, from its start', () => {
      const log = logOf(['x'.repeat(5_000), 'hit']);
      const context = searchLog(log, 'hit').lines[0]?.text ?? '';
      expect(context.startsWith('x'.repeat(MAX_LINE_CHARS))).toBe(true);
      expect(context).toContain('[line cut: 3000 more characters]');
    });

    it('shows a later match that sits in the context of an earlier one with its match inside', () => {
      const log = logOf([
        'hit one',
        `${'a'.repeat(4_000)}HIT two${'b'.repeat(100)}`,
      ]);
      const result = searchLog(log, 'hit');
      expect(result.matchingLines).toEqual([1, 2]);
      expect(result.lines[1]?.text).toContain('HIT two');
    });
  });

  it('stays fast and exact for a search that matches every line of a huge log', () => {
    const count = 300_000;
    const log = redactLog('match line\n'.repeat(count));
    const started = performance.now();
    const result = searchLog(log, 'MATCH');
    const elapsed = performance.now() - started;
    expect(result.totalMatches).toBe(count);
    expect(result.matchingLines).toHaveLength(MAX_MATCHES);
    expect(result.omittedMatches).toBe(count - MAX_MATCHES);
    expect(elapsed).toBeLessThan(5_000);
    expect(MAX_PAGE_LINES).toBeGreaterThan(0);
  });
});
