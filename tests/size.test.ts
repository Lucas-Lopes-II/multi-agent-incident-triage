import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { MAX_LOG_BYTES } from '../src/input/read-log.ts';
import { redact, RedactionError } from '../src/redaction/redact.ts';
import { fakeSecrets } from './support/fake-secrets.ts';
import { runCli } from './support/run-cli.ts';

// NFR-001 gives a whole run 30 seconds. Reading, redacting and selecting the largest log
// allowed must leave most of that to the model call, so they get a third of it.
const BUDGET_MS = 10_000;

const TIMESTAMP = '2026-11-29T10:15:42.1234567Z ';
const FAILURE = '##[error]Process completed with exit code 1.';

/**
 * A job log just under the 50 MB limit: build output with a secret every 500 lines, so
 * redaction has work to do, and the failure on the last line.
 */
function largestLog(): { text: string; lineCount: number } {
  const secretLines = [
    () => `remote: Invalid username or token: ${fakeSecrets.githubToken()}`,
    () => `DB_PASSWORD=${fakeSecrets.password()}`,
    () => `> Authorization: Bearer ${fakeSecrets.password()}`,
    () => `Author: Jane Doe <${fakeSecrets.email()}>`,
  ];
  const last = `${TIMESTAMP}${FAILURE}\n`;
  const lines: string[] = [];
  let bytes = last.length;
  for (let index = 0; ; index += 1) {
    const text =
      index % 500 === 0
        ? (secretLines[(index / 500) % secretLines.length]?.() ?? '')
        : `Compiling module ${String(index)} of the shop bundle (src/components/Cart.tsx) in 12ms`;
    const line = `${TIMESTAMP}${text}\n`;
    // Every character is ASCII, so the length is the size in bytes.
    if (bytes + line.length > MAX_LOG_BYTES) break;
    lines.push(line);
    bytes += line.length;
  }
  lines.push(last);
  return { text: lines.join(''), lineCount: lines.length };
}

it('NFR-001: a 50 MB log is read, redacted and selected well within the time budget', async () => {
  const { text, lineCount } = largestLog();
  const dir = await mkdtemp(join(tmpdir(), 'explain-log-'));
  // Without this, every run would leave 50 MB in the temp folder.
  onTestFinished(() => rm(dir, { recursive: true }));
  const file = join(dir, 'big.log');
  await writeFile(file, text);

  // The whole preview command, from start to output, as a user would run it.
  const startedAt = performance.now();
  const { status, stdout } = await runCli([file, '--preview']);
  const elapsedMs = performance.now() - startedAt;

  expect(status).toBe(0);
  expect(stdout).toContain(
    `of ${String(lineCount)}. The other lines did not fit.`,
  );
  expect(stdout).toContain(`${String(lineCount)}\t${FAILURE}`);
  expect(elapsedMs).toBeLessThan(BUDGET_MS);
}, 60_000);

it('GR-001: a 50 MB log of different JWTs, each printed twice, gets an answer', () => {
  const line = () => {
    const jwt = fakeSecrets.jwt();
    return `token=${jwt}. The token was ${jwt}\n`;
  };
  const count = Math.ceil(MAX_LOG_BYTES / line().length);
  const log = Array.from({ length: count }, line).join('');

  expect(redact(log).counts.jwt).toBe(2 * count);
}, 120_000);

it.each([
  ['quotes', '"'],
  ['commas', ','],
  ['brackets', ']'],
  ['backslashes', '\\'],
  ['fields', '","'],
  ['short secrets before a field', 'pass=a","'],
  ['short headers before a field', 'Authorization: a","'],
  ['short masked values before a field', '::add-mask::a","'],
  ['short passwords of a URL before a field', 'https://x:a@","@'],
])(
  'spec 002, FR-011: many %s get an answer soon',
  { timeout: 60_000 },
  (_, text) => {
    // A tenth of the largest log, so that a slow computer passes too. A search that reads the line again
    // from each value, quote or backslash would take hours.
    const many = text.repeat(MAX_LOG_BYTES / 10 / text.length);
    for (const before of ['', 'token=a: ', 'x ::add-mask::a', 'password="a']) {
      const startedAt = performance.now();
      try {
        redact(before + many);
      } catch (error) {
        expect(error).toBeInstanceOf(RedactionError);
      }
      expect(performance.now() - startedAt).toBeLessThan(20_000);
    }
  },
);

it('spec 002, FR-011: a 50 MB log with a secret on every line stops at the size limit', () => {
  const log = 'pwd=x\n'.repeat(Math.floor(MAX_LOG_BYTES / 6));

  const startedAt = performance.now();
  expect(() => redact(log)).toThrow(new RedactionError('too-large'));
  // The most that the worst log may take (spec 002's plan, "Redaction").
  expect(performance.now() - startedAt).toBeLessThan(20_000);
}, 60_000);
