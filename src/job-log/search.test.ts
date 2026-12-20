import { describe, expect, it } from 'vitest';

import { MAX_LINE_CHARS } from '../context/select.ts';
import { redactLog } from '../redaction/redact.ts';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { MAX_RESULT_CHARS } from './page.ts';
import {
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
    expect(searchLog(log, 'npm err!')).toEqual({
      lines: [
        { line: 8, text: 'quiet 8' },
        { line: 9, text: 'quiet 9' },
        { line: 10, text: 'npm ERR! code E404' },
        { line: 11, text: 'quiet 11' },
        { line: 12, text: 'quiet 12' },
      ],
      matchingLines: [10],
      totalMatches: 1,
      omittedMatches: 0,
    });
  });

  it('gives only the context that exists, and lists overlapping context once', () => {
    const edges = searchLog(logWith(10, { 1: 'boom', 10: 'boom' }), 'BOOM');
    expect(numbers(edges)).toEqual([1, 2, 3, 8, 9, 10]);
    const log = logWith(20, { 5: 'x fail', 7: 'x fail', 8: 'x fail' });
    const overlap = searchLog(log, 'fail');
    expect(numbers(overlap)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    expect(overlap.matchingLines).toEqual([5, 7, 8]);
  });

  it('returns the first 20 matches and the total, and shows the 21st only as context', () => {
    const log = logOf(
      Array.from({ length: 100 }, (_, i) => (i < 21 ? 'hit' : `q${String(i)}`)),
    );
    const result = searchLog(log, 'hit');
    expect(result.matchingLines).toEqual(
      Array.from({ length: MAX_MATCHES }, (_, i) => i + 1),
    );
    expect(numbers(result).at(-1)).toBe(22);
    expect(numbers(result)).toContain(21);
    expect([result.totalMatches, result.omittedMatches]).toEqual([21, 1]);
  });

  it('FR-014: cuts a context line that matches around its match, though it is not listed', () => {
    const lines = Array.from<string>({ length: 25 })
      .fill('hit', 0, 20)
      .fill('q', 20);
    lines[20] = `${'a'.repeat(4_000)}HIT end`;
    const result = searchLog(logOf(lines), 'hit');
    expect(result.matchingLines).not.toContain(21);
    expect(result.lines.find((l) => l.line === 21)?.text).toContain('HIT end');
  });

  it.each([
    ['a.c', [1]],
    ['(y)', [3]],
    ['[z]', [4]],
    ['a+b', [5]],
    ['a\\b', [6]],
    ['\\', [6]],
    ['$1^', [7]],
    ['.*', []],
    ['ÉCHEC', [8]],
    [' b', [10]],
    ['kel', [11]],
    ['\uD83D', []],
  ])('matches "%s" as plain text, ignoring case, as typed', (text, lines) => {
    const log = logOf(
      'a.c abc|x|x(y)|[z]|a+b|a\\b|$1^|échec|Ω done Straße|a b|\u212Aelvin 😀'.split(
        '|',
      ),
    );
    expect(searchLog(log, text).matchingLines).toEqual(lines);
  });

  it('searches the line without its timestamp, so a match is always visible', () => {
    const log = logOf([`${STAMP}hello`, `${STAMP}world`]);
    expect(searchLog(log, '2026-11-29').totalMatches).toBe(0);
    expect(searchLog(log, 'Z h').totalMatches).toBe(0);
    expect(searchLog(log, 'hello').lines[0]).toEqual({
      line: 1,
      text: 'hello',
    });
  });

  it('works on the redacted log, so a secret cannot be found', () => {
    const token = fakeSecrets.githubToken();
    const log = logOf([`using ${token} now`, 'next']);
    expect(searchLog(log, token).totalMatches).toBe(0);
  });

  it('gives an empty result when nothing matches, and for an empty log', () => {
    const none = { lines: [], matchingLines: [], totalMatches: 0 };
    expect(searchLog(logWith(5, {}), 'zzz')).toMatchObject(none);
    expect(searchLog(redactLog(''), 'a')).toMatchObject(none);
  });

  it('counts the 200 characters as Unicode code points, like the tool schema', () => {
    const log = logWith(3, {});
    expect(() =>
      searchLog(log, '\u{1F600}'.repeat(MAX_SEARCH_TEXT_CHARS)),
    ).not.toThrow();
    expect(() =>
      searchLog(log, '\u{1F600}'.repeat(MAX_SEARCH_TEXT_CHARS + 1)),
    ).toThrow(RangeError);
  });

  it('refuses an empty text and one over 200 characters, without repeating it', () => {
    const log = logWith(3, {});
    expect(() => searchLog(log, '')).toThrow(RangeError);
    expect(() => searchLog(log, 'a'.repeat(201))).toThrow(RangeError);
    expect(() =>
      searchLog(log, 'a'.repeat(MAX_SEARCH_TEXT_CHARS)),
    ).not.toThrow();
    expect(() => searchLog(log, 'SECRET-'.repeat(40))).toThrow(/^(?!.*SECRET)/);
  });

  describe('size limit', () => {
    it('stops at the first match that does not fit, and does not skip to a later one', () => {
      const lines = Array.from({ length: 60 }, () => 'q');
      lines[0] = 'hit';
      lines[19] = `hit ${'x'.repeat(2_000)}`;
      lines[39] = 'hit';
      const result = searchLog(logOf(lines), 'hit', { maxChars: 1_000 });
      expect(result).toMatchObject({ matchingLines: [1], omittedMatches: 2 });
    });

    it('counts the size on the final JSON, at the exact limit', () => {
      const log = logWith(30, { 5: 'hit', 25: 'hit' });
      const exact = jsonChars(searchLog(log, 'hit'));
      const at = (maxChars: number) =>
        searchLog(log, 'hit', { maxChars }).matchingLines;
      expect(at(exact)).toEqual([5, 25]);
      expect(at(exact - 1)).toEqual([5]);
    });

    it('drops context lines from the first match one line on each side at a time, and still adds later matches whole', () => {
      const big = 'c'.repeat(900);
      const one = searchLog(logOf([big, 'small', 'hit', 'small', big]), 'hit', {
        maxChars: 1_000,
      });
      expect(numbers(one)).toEqual([2, 3, 4]);
      const later = logOf([
        'c'.repeat(1_100),
        'hit',
        'q',
        'q',
        'q',
        'hit',
        'q',
        'q',
      ]);
      const both = searchLog(later, 'hit', { maxChars: 1_000 });
      expect(both.matchingLines).toEqual([2, 6]);
      expect(numbers(both)).toEqual([2, 4, 5, 6, 7, 8]);
    });

    it('keeps the first match without its context when they do not fit, and never comes back empty', () => {
      const log = logOf([
        ...Array.from({ length: 5 }, () => 'c'.repeat(300)),
        `hit ${'y'.repeat(1_500)}`,
        ...Array.from({ length: 5 }, () => 'c'.repeat(300)),
      ]);
      const full = searchLog(log, 'hit');
      const limit = jsonChars(full) - 1;
      const result = searchLog(log, 'hit', { maxChars: limit });
      expect(result.matchingLines).toEqual([6]);
      expect(result.lines.length).toBeLessThan(full.lines.length);
      expect(jsonChars(result)).toBeLessThanOrEqual(limit);
      expect(numbers(searchLog(log, 'hit', { maxChars: 10 }))).toEqual([6]);
    });

    it('keeps the default result under 20,000 characters with room for the facts', () => {
      const log = logOf(
        Array.from({ length: 100 }, () => `hit ${'x'.repeat(1_000)}`),
      );
      const size = jsonChars(searchLog(log, 'hit'));
      expect(size).toBeGreaterThan(10_000);
      expect(size).toBeLessThanOrEqual(MAX_RESULT_CHARS - 1_000);
    });
  });

  describe('long lines', () => {
    const textOf = (line: string, search: string) =>
      searchLog(logOf([line]), search).lines[0]?.text ?? '';

    it('FR-014: keeps the match that the search found, past the cut point of a page', () => {
      const text = textOf(
        `${STAMP}${'a'.repeat(4_000)}NEEDLE${'b'.repeat(4_000)}`,
        'needle',
      );
      expect(text).toContain('NEEDLE');
      expect(text).toContain('characters before]');
    });

    it('FR-014: keeps the first match, when the same text is far apart in one line', () => {
      const line = `${'a'.repeat(3_000)}NEEDLE one${'b'.repeat(3_000)}NEEDLE two`;
      const text = textOf(line, 'needle');
      expect(text).toContain('NEEDLE one');
      expect(text).not.toContain('NEEDLE two');
    });

    it('cuts a context line like a page does, from its start', () => {
      const context = searchLog(logOf(['x'.repeat(5_000), 'hit']), 'hit')
        .lines[0]?.text;
      expect(context?.startsWith('x'.repeat(MAX_LINE_CHARS))).toBe(true);
      expect(context).toContain('[line cut: 3000 more characters]');
    });

    it('keeps the match of a line that is also the context of an earlier match', () => {
      const log = logOf(['hit one', `${'a'.repeat(4_000)}HIT two`]);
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
    expect(result.totalMatches).toBe(count);
    expect(result.omittedMatches).toBe(count - MAX_MATCHES);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
