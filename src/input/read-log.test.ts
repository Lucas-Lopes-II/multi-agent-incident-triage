import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LogInputError,
  MAX_LOG_BYTES,
  decodeLog,
  readLog,
} from './read-log.ts';

function problemOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof LogInputError ? error.problem : 'unexpected error';
  }
  return undefined;
}

const utf8 = (text: string) => new TextEncoder().encode(text);

describe('decodeLog', () => {
  it('FR-001: returns the text of a UTF-8 log', () => {
    const text = '##[group]Run npm test\nnpm ERR! Test failed. ✗ 1 failing\n';
    expect(decodeLog(utf8(text))).toBe(text);
  });

  it('FR-001: keeps Windows line endings as they are', () => {
    expect(decodeLog(utf8('line one\r\nline two\r\n'))).toBe(
      'line one\r\nline two\r\n',
    );
  });

  it('FR-002: rejects an empty file', () => {
    expect(problemOf(() => decodeLog(new Uint8Array()))).toBe('empty');
  });

  it('FR-002: rejects a file with only blank lines', () => {
    expect(problemOf(() => decodeLog(utf8('\n  \n\t\n')))).toBe('empty');
  });

  it('FR-002: rejects binary data', () => {
    expect(
      problemOf(() => decodeLog(new Uint8Array([0x50, 0x4b, 0x00, 0x03]))),
    ).toBe('not-text');
  });

  it('FR-002: rejects bytes that are not UTF-8', () => {
    expect(
      problemOf(() => decodeLog(new Uint8Array([0x41, 0xff, 0xfe, 0x42]))),
    ).toBe('not-text');
  });
});

describe('readLog', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'read-log-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('FR-001: reads one log file', async () => {
    const path = join(dir, 'job.log');
    await writeFile(path, 'Error: Process completed with exit code 1.\n');
    expect(await readLog(path)).toBe(
      'Error: Process completed with exit code 1.\n',
    );
  });

  it('FR-002: says so when the file does not exist', async () => {
    await expect(readLog(join(dir, 'missing.log'))).rejects.toMatchObject({
      problem: 'not-found',
    });
  });

  it('FR-002: rejects a directory', async () => {
    await expect(readLog(dir)).rejects.toMatchObject({ problem: 'not-a-file' });
  });

  it('FR-002: rejects a file over 50 MB without reading it', async () => {
    expect(MAX_LOG_BYTES).toBe(50 * 1024 * 1024);
    const path = join(dir, 'huge.log');
    await writeFile(path, '');
    // A sparse file: it reports the size without using the disk space.
    await truncate(path, MAX_LOG_BYTES + 1);
    await expect(readLog(path)).rejects.toMatchObject({ problem: 'too-large' });
  });
});
