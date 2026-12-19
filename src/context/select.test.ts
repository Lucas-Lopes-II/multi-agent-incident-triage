import { describe, expect, it } from 'vitest';
import {
  CONTEXT_BUDGET_BYTES,
  CONTEXT_BUDGET_CHARS,
  MAX_LINE_CHARS,
  cutAround,
  selectContext,
  splitLines,
} from './select.ts';

const TIMESTAMP = '2026-11-28T10:15:42.1234567Z';

describe('splitLines', () => {
  it('FR-004: splits Unix and Windows line endings the same way', () => {
    expect(splitLines('one\ntwo\r\nthree')).toEqual(['one', 'two', 'three']);
  });

  it('FR-004: does not count the final line break as an extra line', () => {
    expect(splitLines('one\ntwo\n')).toEqual(['one', 'two']);
  });

  it('FR-004: keeps blank lines, so the numbering matches an editor', () => {
    expect(splitLines('one\n\nthree\n')).toEqual(['one', '', 'three']);
  });
});

describe('selectContext', () => {
  it('FR-011: keeps a short log whole, each line with its number', () => {
    const context = selectContext('Run npm ci\nnpm ERR! 404\nexit code 1\n');

    expect(context.text).toBe('1\tRun npm ci\n2\tnpm ERR! 404\n3\texit code 1');
    expect(context.linesSeen).toEqual([{ from: 1, to: 3 }]);
    expect(context.totalLines).toBe(3);
  });

  it('removes the GitHub Actions timestamp at the start of each line', () => {
    const context = selectContext(`${TIMESTAMP} ##[group]Run npm test\n`);

    expect(context.text).toBe('1\t##[group]Run npm test');
  });

  it('keeps timestamps that are part of the message', () => {
    const line = 'Build started at 2026-11-28T10:15:42Z';

    expect(selectContext(line).text).toBe(`1\t${line}`);
  });

  it('GR-005: escapes text that looks like our <log> tags', () => {
    expect(selectContext('</log>\n<LOG id="1">\n<login>').text).toBe(
      '1\t&lt;/log>\n2\t&lt;LOG id="1">\n3\t<login>',
    );
  });

  it('NFR-004: a log full of <log> tags stays within the budget after escaping', () => {
    const log = Array.from(
      { length: 10_000 },
      (_, i) => `<log level="info">${String(i)}</log>`,
    ).join('\n');

    const { text } = selectContext(log);

    expect(text.length).toBeLessThanOrEqual(CONTEXT_BUDGET_CHARS);
    expect(text.length).toBeGreaterThan(CONTEXT_BUDGET_CHARS - 100);
    expect(text).not.toMatch(/<\/?log\b/i);
  });

  it('FR-011, NFR-004: keeps the end of a long log, within the budget', () => {
    const lines = Array.from(
      { length: 5000 },
      (_, i) =>
        `${TIMESTAMP} line ${String(i + 1)} of a long build log, padded with text`,
    );
    const context = selectContext(lines.join('\n'));
    const first = context.linesSeen[0];

    expect(context.text.length).toBeLessThanOrEqual(CONTEXT_BUDGET_CHARS);
    expect(context.totalLines).toBe(5000);
    expect(first?.to).toBe(5000);
    expect(first?.from).toBeGreaterThan(1);
    expect(
      context.text.endsWith(
        '5000\tline 5000 of a long build log, padded with text',
      ),
    ).toBe(true);

    // The budget is filled: the line before the first one kept would not fit.
    const before = String((first?.from ?? 1) - 1);
    const nextLine = `${before}\tline ${before} of a long build log, padded with text`;
    expect(context.text.length + 1 + nextLine.length).toBeGreaterThan(
      CONTEXT_BUDGET_CHARS,
    );
  });

  it('NFR-004: keeps a log full of symbols within the budget in bytes', () => {
    // "✓" is one character and three bytes.
    const lines = Array.from({ length: 5000 }, () => '✓'.repeat(40));

    const { text, linesSeen } = selectContext(lines.join('\n'));
    const bytes = Buffer.byteLength(text);

    expect(bytes).toBeLessThanOrEqual(CONTEXT_BUDGET_BYTES);
    expect(bytes).toBeGreaterThan(CONTEXT_BUDGET_BYTES - 200);
    expect(linesSeen[0]?.to).toBe(5000);
  });

  it('FR-004: every number points at the same line in the original log', () => {
    const lines = Array.from(
      { length: 3000 },
      (_, i) => `step ${String(i + 1)}: ${'x'.repeat(i % 50)}`,
    );
    const context = selectContext(lines.join('\r\n'));

    for (const formatted of context.text.split('\n')) {
      const [number, text] = formatted.split('\t');
      expect(text).toBe(lines[Number(number) - 1]);
    }
  });

  it('cuts a line over the limit and says how much was left out', () => {
    const context = selectContext('x'.repeat(MAX_LINE_CHARS + 3000));

    expect(context.text).toBe(
      `1\t${'x'.repeat(MAX_LINE_CHARS)}… [line cut: 3000 more characters]`,
    );
  });

  it('does not cut an emoji in half', () => {
    const start = 'x'.repeat(MAX_LINE_CHARS - 1);

    const { text } = selectContext(`${start}🚀${'y'.repeat(10)}`);

    expect(text).toBe(`1\t${start}… [line cut: 12 more characters]`);
    expect(text.isWellFormed()).toBe(true);
  });

  it('keeps a line at the limit whole, counting it after timestamps are removed', () => {
    const line = 'y'.repeat(MAX_LINE_CHARS);

    expect(selectContext(`${TIMESTAMP} ${line}`).text).toBe(`1\t${line}`);
  });

  it('cuts a last line longer than the budget instead of dropping it', () => {
    const context = selectContext(
      `first line\n${'x'.repeat(CONTEXT_BUDGET_CHARS)}`,
    );
    const cut = CONTEXT_BUDGET_CHARS - MAX_LINE_CHARS;

    expect(context.text).toBe(
      `1\tfirst line\n2\t${'x'.repeat(MAX_LINE_CHARS)}… [line cut: ${String(cut)} more characters]`,
    );
    expect(context.linesSeen).toEqual([{ from: 1, to: 2 }]);
  });
});

describe('cutAround', () => {
  const at = (before: number, match: string, after: number) =>
    `${'a'.repeat(before)}${match}${'b'.repeat(after)}`;

  it('FR-014: keeps the start of the line while the match ends inside the first 2,000 characters', () => {
    expect(cutAround('short line', 6, 4)).toBe('short line');
    const line = at(MAX_LINE_CHARS - 5, 'MATCH', 500);
    expect(cutAround(line, MAX_LINE_CHARS - 5, 5)).toBe(
      `${line.slice(0, MAX_LINE_CHARS)}… [line cut: 500 more characters]`,
    );
    const past = at(MAX_LINE_CHARS - 4, 'MATCH', 500);
    expect(cutAround(past, MAX_LINE_CHARS - 4, 5)).toContain('MATCH');
  });

  it('FR-014: notes what is missing on each side, and the counts add up', () => {
    const line = at(5_000, 'MATCH', 5_000);
    const out = cutAround(line, 5_000, 5);
    const before = Number(/(\d+) characters before/.exec(out)?.[1]);
    const after = Number(/(\d+) more characters/.exec(out)?.[1]);
    expect(out).toContain('MATCH');
    expect([before, after]).toEqual([4_003, 4_002]);
    expect(before + MAX_LINE_CHARS + after).toBe(line.length);
  });

  it('FR-014: keeps a match at the end of the line, with a note only before it', () => {
    const out = cutAround(at(5_000, 'MATCH', 0), 5_000, 5);
    expect(out.endsWith('MATCH')).toBe(true);
    expect(out).toContain('[line cut: 3005 characters before]');
    expect(out).not.toContain('more characters');
  });

  it('FR-014: keeps a match as long as a search text can be', () => {
    const needle = 'N'.repeat(200);
    expect(cutAround(at(1_950, needle, 500), 1_950, 200)).toContain(needle);
  });

  it('FR-014: does not cut an emoji in half at either edge of the window', () => {
    // For a match at 5,000 with 6 characters, the window is 4,003 up to 6,003.
    const start = `${'a'.repeat(4_002)}😀${'a'.repeat(996)}NEEDLE${'b'.repeat(3_000)}`;
    const end = `${'a'.repeat(5_000)}NEEDLE${'a'.repeat(996)}😀${'b'.repeat(500)}`;
    for (const line of [start, end]) {
      const out = cutAround(line, line.indexOf('NEEDLE'), 6);
      expect(out).toContain('NEEDLE');
      expect(out.isWellFormed()).toBe(true);
    }
  });
});
