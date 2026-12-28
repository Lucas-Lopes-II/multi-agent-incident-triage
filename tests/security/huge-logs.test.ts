import { afterEach, describe, expect, it } from 'vitest';
import {
  jobLogAnswer,
  piecesBody,
  type FakeAnswer,
  type RecordedRequest,
} from '../support/fake-github.ts';
import { fakeSecrets } from '../support/fake-secrets.ts';
import { seededRandom } from '../support/generated-runs.ts';
import {
  closeAndCheckRequests,
  connectTools,
  errorOf,
  jobToolCalls,
} from './tool-server.ts';

afterEach(closeAndCheckRequests);

// The limits of the spec, written here and not imported, so a changed constant fails a test.
const MAX_RESULT_CHARS = 20_000; // NFR-003
const MAX_PAGE_LINES = 200; // FR-005
const MAX_MATCHES = 20; // FR-006
const MAX_LINE_CHARS = 2_000; // FR-014
const MB = 1024 * 1024;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;
const STAMP = '2026-12-20T10:00:00.1234567Z ';
const STORAGE = 'https://storage.example.test/';

type Server = Awaited<ReturnType<typeof connectTools>>;
type Line = { line: number; text: string };
type Page = {
  totalLines: number;
  previousPageStart: number | null;
  nextPageStart: number | null;
  untrusted: { lines: Line[] };
};
type Search = {
  totalMatches: number;
  omittedMatches: number;
  matchingLines: number[];
  untrusted: { lines: Line[] };
};

const textOf = (result: unknown) =>
  (result as { content: [{ text: string }] }).content[0].text;

/** A result that worked and fits NFR-003, counted once as the protocol's text. */
function fitting(result: { isError?: unknown; content?: unknown }): unknown {
  expect(result.isError).not.toBe(true);
  expect(textOf(result).length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
  return JSON.parse(textOf(result));
}

async function readPage(client: Server['client'], startLine?: number) {
  const result = await client.callTool({
    name: 'read_job_log',
    arguments: { repository: 'acme/widgets', jobId: 42, startLine },
  });
  return fitting(result) as Page;
}

async function search(client: Server['client'], text: string) {
  const result = await client.callTool({
    name: 'search_job_log',
    arguments: { repository: 'acme/widgets', jobId: 42, text },
  });
  return fitting(result) as Search;
}

/** A line as a page shows it: no timestamp, and cut at 2,000 characters with a note. */
function shown(line: string): string {
  const text = line.replace(TIMESTAMP, '');
  if (text.length <= MAX_LINE_CHARS) return text;
  const more = text.length - MAX_LINE_CHARS;
  return `${text.slice(0, MAX_LINE_CHARS)}… [line cut: ${String(more)} more characters]`;
}

/**
 * Lines of every kind that a page must handle: empty, short, over 2,000 characters, full of
 * characters that JSON writes with two or six (`\u001c`, which redaction keeps), and with
 * GitHub's timestamp. ASCII only, so a character is one UTF-16 unit.
 */
function generatedLines(random: (below: number) => number, count: number) {
  const kinds = [
    () => '',
    () => 'npm ERR! code E404',
    () => `${STAMP}Run npm test`,
    () => 'y'.repeat(MAX_LINE_CHARS + 1 + random(5_000)),
    () => '"\\'.repeat(1 + random(1_500)),
    () => '\u001c'.repeat(1 + random(3_000)),
  ];
  return Array.from({ length: count }, (_, i) => {
    const make = kinds[random(kinds.length)] ?? (() => '');
    return `${make()}${i % 7 === 0 ? ` #${String(i + 1)}` : ''}`;
  });
}

describe('security: oversized logs', () => {
  // 50 pieces of 1 MB and one byte more, sent one by one, so the test never builds 51 MB of text.
  const piece = new TextEncoder().encode(`${'x'.repeat(MB - 1)}\n`);
  const overLimit = piecesBody((i) =>
    i < 50 ? piece : i === 50 ? Uint8Array.of(0x78) : undefined,
  );
  const jobLog = jobLogAnswer('unused');
  const answer = (request: RecordedRequest): FakeAnswer | undefined =>
    request.url.startsWith(STORAGE) ? { stream: overLimit } : jobLog(request);

  it('FR-011: every job tool refuses a log over 50 MB, and no model is asked', async () => {
    const { client, model } = await connectTools(answer);

    for (const call of jobToolCalls('acme/widgets')) {
      const result = await client.callTool(call);
      const error = errorOf(result);
      expect(error.code, call.name).toBe('log-too-large');
      expect(error.message, call.name).toContain('50 MB');
      expect(textOf(result)).not.toContain('xxxx');
    }
    expect(model.requests).toHaveLength(0);
  }, 30_000);
});

describe('security: logs that redaction cannot finish', () => {
  // Built inside each test, so the suite never holds all of them.
  const begin = fakeSecrets.privateKeyLines()[0] ?? '';
  const keyWithNoEnd = (megabytes: number) =>
    `${begin}\n${'x\n'.repeat((megabytes * MB) / 2)}`;
  const TOO_LARGE = {
    code: 'log-too-large',
    message:
      'Hiding the secrets of this log made it larger than 100 MB, which is the limit. This server cannot read it: open the job on GitHub instead.',
  };
  const FAILED = {
    code: 'redaction-failed',
    message:
      'The secrets of this log could not be hidden, so the log is not used. Trying again will not help: open the job on GitHub instead.',
  };
  const slowSearch = () =>
    `pwd=QQQQQQQQ\npwd=${'Q'.repeat(60_000)}\n${'Q'.repeat(120_000)}`;

  it.each([
    ['FR-011: a 9 MB', TOO_LARGE, () => keyWithNoEnd(9)],
    ['FR-011: a 48 MB', TOO_LARGE, () => keyWithNoEnd(48)],
    ['GR-001: a slow', FAILED, slowSearch],
  ])(
    '%s log is refused, and downloaded once for every call',
    async (_, error, log) => {
      const { client, model, requests } = await connectTools(
        jobLogAnswer(log()),
      );

      const calls = jobToolCalls('acme/widgets');
      for (const call of [...calls, ...calls]) {
        expect(errorOf(await client.callTool(call)), call.name).toEqual(error);
      }

      const downloads = requests.filter(({ url }) => url.startsWith(STORAGE));
      expect(downloads).toHaveLength(1);
      expect(model.requests).toHaveLength(0);
    },
    60_000,
  );
});

describe('security: pages of a huge log', () => {
  const lines = generatedLines(seededRandom(20), 1_500);
  const log = lines.join('\n');

  it('FR-005: the first, the last and an out-of-range page', async () => {
    const { client } = await connectTools(jobLogAnswer(log));

    const first = await readPage(client, 1);
    const last = await readPage(client);
    const past = await readPage(client, lines.length + 1);

    expect(first.untrusted.lines[0]).toEqual({
      line: 1,
      text: shown(lines[0] ?? ''),
    });
    expect(first.previousPageStart).toBeNull();
    expect(last.untrusted.lines.at(-1)?.line).toBe(lines.length);
    expect(last.nextPageStart).toBeNull();
    expect(past).toMatchObject({
      totalLines: lines.length,
      previousPageStart: last.untrusted.lines[0]?.line,
      nextPageStart: null,
      untrusted: { lines: [] },
    });
  });

  it('FR-005: a page of short lines stops at 200, from the start and from the end', async () => {
    const { client } = await connectTools(
      jobLogAnswer(`${'npm ERR!\n'.repeat(99_999)}npm ERR!`),
    );

    const first = await readPage(client, 1);
    const last = await readPage(client);

    expect(first.untrusted.lines).toHaveLength(MAX_PAGE_LINES);
    expect(first.nextPageStart).toBe(MAX_PAGE_LINES + 1);
    expect(last.untrusted.lines).toHaveLength(MAX_PAGE_LINES);
    expect(last.untrusted.lines[0]?.line).toBe(100_000 - MAX_PAGE_LINES + 1);
    expect(last.previousPageStart).toBe(100_000 - 2 * MAX_PAGE_LINES + 1);
  });

  it('FR-005, FR-014: forwards, the pages show every line once and in order; backwards, they skip none', async () => {
    const { client } = await connectTools(jobLogAnswer(log));
    const expected = lines.map((line, i) => ({
      line: i + 1,
      text: shown(line),
    }));

    const forward: Line[] = [];
    let endedEarly = 0;
    for (let start: number | null = 1; start !== null;) {
      const page = await readPage(client, start);
      expect(page.untrusted.lines.length).toBeLessThanOrEqual(MAX_PAGE_LINES);
      expect(page.untrusted.lines[0]?.line).toBe(start);
      if (
        page.nextPageStart !== null &&
        page.untrusted.lines.length < MAX_PAGE_LINES
      ) {
        endedEarly += 1;
      }
      forward.push(...page.untrusted.lines);
      start = page.nextPageStart;
    }
    // Backwards, the page is still read forwards from its start, so it can run into the page
    // after it, as the plan's walk allows. It must never leave a gap.
    const backward = new Map<number, string>();
    let page = await readPage(client);
    for (;;) {
      for (const { line, text } of page.untrusted.lines)
        backward.set(line, text);
      const start = page.previousPageStart;
      if (start === null) break;
      const end = page.untrusted.lines[0]?.line ?? 0;
      page = await readPage(client, start);
      expect(page.untrusted.lines[0]?.line).toBe(start);
      expect(page.untrusted.lines.at(-1)?.line).toBeGreaterThanOrEqual(end - 1);
    }

    expect(forward).toEqual(expected);
    expect(
      [...backward]
        .sort(([a], [b]) => a - b)
        .map(([line, text]) => ({ line, text })),
    ).toEqual(expected);
    // The long lines, and those that JSON makes up to six times longer, ended pages early.
    expect(endedEarly).toBeGreaterThan(0);
  }, 30_000);
});

describe('security: very long lines', () => {
  const end = 'npm ERR! the cause is here';
  const long = `${'z'.repeat(MB)} ${end}`;

  it('FR-014: a page cuts a line of 1 MB, and a search keeps its match', async () => {
    const { client } = await connectTools(jobLogAnswer(`start\n${long}\ndone`));

    const page = await readPage(client, 1);
    const found = await search(client, 'THE CAUSE');

    expect(page.untrusted.lines[1]).toEqual({ line: 2, text: shown(long) });
    expect(found.matchingLines).toEqual([2]);
    const match = found.untrusted.lines.find(({ line }) => line === 2);
    expect(match?.text).toContain(end);
    expect(match?.text).toMatch(/^\[line cut: \d+ characters before\] …/);
    expect(match?.text.length).toBeLessThan(MAX_LINE_CHARS + 50);
  });

  it('FR-014: explain_job quotes a cited line of 1 MB cut like a page', async () => {
    const { client } = await connectTools(
      jobLogAnswer(`start\n${'\u001c'.repeat(MB)}\ndone`),
      {
        status: 'failure found',
        summary: 'The job failed.',
        confidence: 'low',
        category: 'other',
        failedStep: 'build',
        cause: 'A broken line.',
        evidenceLines: [2],
        nextSteps: [{ action: 'Look at line 2.', reason: 'It is broken.' }],
      },
    );

    const result = await client.callTool({
      name: 'explain_job',
      arguments: { repository: 'acme/widgets', jobId: 42 },
    });

    const report = fitting(result) as { untrusted: { evidence: Line[] } };
    expect(report.untrusted.evidence).toEqual([
      { line: 2, text: shown('\u001c'.repeat(MB)) },
    ]);
  });
});

describe('security: a secret across a cut', () => {
  /** Every piece of 8 characters of each text, which must come out nowhere. */
  const piecesOf = (texts: string[]) =>
    texts.flatMap((text) =>
      Array.from({ length: text.length - 7 }, (_, i) => text.slice(i, i + 8)),
    );

  it('FR-014, GR-001: a token across the 2,000-character cut comes out of no page or search', async () => {
    const token = fakeSecrets.githubToken();
    const line = `${'a'.repeat(MAX_LINE_CHARS - 20)}${token}${'b'.repeat(MAX_LINE_CHARS)} end`;
    const { client } = await connectTools(jobLogAnswer(`start\n${line}\ndone`));

    const results = [
      await readPage(client, 1),
      await search(client, 'aaaa'),
      await search(client, 'bbbb'),
      await search(client, ' end'),
      await search(client, 'REDACTED'),
    ];

    const out = JSON.stringify(results);
    for (const piece of piecesOf([token])) expect(out).not.toContain(piece);
    expect(out).toContain('[REDACTED:github-token]');
  });

  it('FR-005, GR-001: a private key across the end of a page comes out of no page or search', async () => {
    const key = fakeSecrets.privateKeyLines();
    const steps = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => `step ${String(from + i)}`);
    // The key takes lines 198 to 203, and the first page ends at line 200.
    const log = [...steps(1, 197), ...key, ...steps(204, 100)].join('\n');
    const { client } = await connectTools(jobLogAnswer(log));

    const first = await readPage(client, 1);
    const results = [
      first,
      await readPage(client, 201),
      await readPage(client, 199),
      await search(client, 'step 197'),
      await search(client, 'step 204'),
      ...(await Promise.all(
        key.map((part) => search(client, part.slice(5, 60))),
      )),
    ];

    expect(first.nextPageStart).toBe(MAX_PAGE_LINES + 1);
    const out = JSON.stringify(results);
    for (const piece of piecesOf(key)) expect(out).not.toContain(piece);
    expect(out).toContain('[REDACTED:private-key]');
  });
});

describe('security: a search that matches every line', () => {
  it('FR-006: counts every match of 200,000 lines and returns the first 20', async () => {
    const count = 200_000;
    const { client } = await connectTools(
      jobLogAnswer(`${STAMP}step failed\n`.repeat(count).slice(0, -1)),
    );

    const found = await search(client, 'FAILED');

    expect(found.totalMatches).toBe(count);
    expect(found.matchingLines).toEqual(
      Array.from({ length: MAX_MATCHES }, (_, i) => i + 1),
    );
    expect(found.omittedMatches).toBe(count - MAX_MATCHES);
    expect(found.untrusted.lines.map(({ line }) => line)).toEqual(
      Array.from({ length: MAX_MATCHES + 2 }, (_, i) => i + 1),
    );
  }, 30_000);

  it('NFR-003: returns fewer matches of long lines, each with its match', async () => {
    const lines = Array.from(
      { length: 50 },
      (_, i) => `${'"'.repeat(3_000 + i)} match ${String(i)}`,
    );
    const { client } = await connectTools(jobLogAnswer(lines.join('\n')));

    const found = await search(client, 'MATCH');

    expect(found.totalMatches).toBe(lines.length);
    expect(found.matchingLines.length).toBeGreaterThan(0);
    expect(found.matchingLines.length).toBeLessThan(MAX_MATCHES);
    expect(found.omittedMatches).toBe(
      lines.length - found.matchingLines.length,
    );
    for (const { text } of found.untrusted.lines) {
      expect(text).toMatch(/ match \d+$/);
    }
  });
});

// Words that a plain lower-case compare treats as the search does: no letter whose case changes
// its length or folds to another letter, as `ß` or the Kelvin sign do.
const WORDS = [
  'Error',
  'ERROR',
  'eRRor',
  'warn',
  'npm',
  'ERR!',
  'a.c',
  'a+b',
  '(x)',
  '[y]',
  '$1',
  '^',
  '|',
  '\\',
  '/',
  '?',
  '*',
  '{2}',
  'Échec',
  'échec',
  'ΩMEGA',
  'ωmega',
  '',
  ' ',
];

/** The matching lines, found by a plain count: lower case on both sides, no pattern. */
function plainMatches(lines: string[], text: string): number[] {
  const needle = text.toLowerCase();
  return lines.flatMap((line, i) =>
    line.replace(TIMESTAMP, '').toLowerCase().includes(needle) ? [i + 1] : [],
  );
}

describe('security: search against a plain count', () => {
  it('FR-006: gives the same matches, total and context over generated logs', async () => {
    const random = seededRandom(2_026);
    const pick = <T>(items: readonly T[]) => items[random(items.length)] as T;

    for (let n = 0; n < 40; n++) {
      const lines = Array.from({ length: 20 + random(300) }, () => {
        const words = Array.from({ length: random(8) }, () => pick(WORDS));
        return `${random(3) === 0 ? STAMP : ''}${words.join(' ')}`;
      });
      const { client } = await connectTools(jobLogAnswer(lines.join('\n')));

      for (let t = 0; t < 5; t++) {
        const source =
          pick(lines).replace(TIMESTAMP, '') || pick(WORDS) || 'npm';
        const from = random(source.length);
        const piece = source.slice(from, from + 1 + random(12));
        const text = random(2) === 0 ? piece.toUpperCase() : piece;
        const label = JSON.stringify({ n, text });

        const found = await search(client, text);
        const matches = plainMatches(lines, text);
        const returned = matches.slice(0, MAX_MATCHES);
        const context = [
          ...new Set(returned.flatMap((m) => [m - 2, m - 1, m, m + 1, m + 2])),
        ].filter((line) => line >= 1 && line <= lines.length);

        expect(found.totalMatches, label).toBe(matches.length);
        expect(found.matchingLines, label).toEqual(returned);
        expect(found.omittedMatches, label).toBe(
          matches.length - returned.length,
        );
        expect(found.untrusted.lines, label).toEqual(
          context
            .sort((a, b) => a - b)
            .map((line) => ({ line, text: shown(lines[line - 1] ?? '') })),
        );
      }
      await closeAndCheckRequests();
    }
  }, 60_000);
});
