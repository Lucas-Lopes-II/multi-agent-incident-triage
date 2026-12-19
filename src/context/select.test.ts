import { describe, expect, it } from 'vitest';
import {
  CONTEXT_BUDGET_BYTES,
  CONTEXT_BUDGET_CHARS,
  MAX_LINE_CHARS,
  cutAround,
  selectContext,
  splitLines,
  stripTimestamp,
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

describe('stripTimestamp', () => {
  it('removes only the timestamp at the start, and does not cut the line', () => {
    expect(stripTimestamp(`${TIMESTAMP} ${'x'.repeat(5_000)}`)).toBe(
      'x'.repeat(5_000),
    );
    expect(stripTimestamp(`say ${TIMESTAMP} `)).toBe(`say ${TIMESTAMP} `);
  });
});

describe('cutAround', () => {
  it('FR-014: keeps a line that fits whole', () => {
    expect(cutAround('short line', 6, 4)).toBe('short line');
  });

  it('FR-014: behaves like cleanLine when the match is in the first 2,000 characters', () => {
    const line = `${'a'.repeat(1_990)}MATCH${'b'.repeat(500)}`;
    expect(cutAround(line, 1_990, 5)).toBe(
      `${line.slice(0, MAX_LINE_CHARS)}… [line cut: 495 more characters]`,
    );
  });

  it('FR-014: puts a match past the cut point inside the window, with notes on both sides', () => {
    const line = `${'a'.repeat(5_000)}MATCH${'b'.repeat(5_000)}`;
    const out = cutAround(line, 5_000, 5);
    expect(out).toContain('MATCH');
    expect(out.startsWith('[line cut: 4003 characters before] …')).toBe(true);
    expect(out.endsWith('… [line cut: 4002 more characters]')).toBe(true);
  });

  it('FR-014: keeps a match at the end of the line, with a note only before it', () => {
    const line = `${'a'.repeat(5_000)}MATCH`;
    const out = cutAround(line, 5_000, 5);
    expect(out.endsWith('MATCH')).toBe(true);
    expect(out).not.toContain('more characters');
    expect(out).toContain('[line cut: 3005 characters before]');
  });
});
