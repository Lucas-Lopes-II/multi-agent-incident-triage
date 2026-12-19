import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The script that breaks a protection and checks that a test notices.
const SCRIPT = join(
  import.meta.dirname,
  '..',
  '.claude',
  'skills',
  'implement',
  'break-code.js',
);

const CODE = `export const isShort = (text) => text.length < 5;
export const isSafe = (text) => !text.includes('<');
`;

describe('break-code', { timeout: 30_000 }, () => {
  let repo = '';

  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd: repo,
        encoding: 'utf8',
      },
    );

  async function run(breaks: unknown) {
    const list = join(repo, '.git', 'breaks.json');
    await writeFile(list, JSON.stringify(breaks));
    const result = spawnSync(process.execPath, [SCRIPT, list], {
      cwd: repo,
      encoding: 'utf8',
    });
    return { ok: result.status === 0, text: result.stdout + result.stderr };
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'break-code-'));
    await writeFile(join(repo, 'code.mjs'), CODE);
    // Its only test protects isShort, and not isSafe.
    await writeFile(
      join(repo, 'test.mjs'),
      "import { isShort } from './code.mjs';\nif (isShort('12345')) process.exit(1);\n",
    );
    await writeFile(
      join(repo, 'package.json'),
      JSON.stringify({ scripts: { test: 'node test.mjs' } }),
    );
    git('init', '--quiet');
    git('add', '--all');
    git('commit', '--quiet', '--message', 'x');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  const short = {
    file: 'code.mjs',
    find: '< 5',
    replace: '< 50',
    why: 'the limit',
  };
  const safe = {
    file: 'code.mjs',
    find: "!text.includes('<')",
    replace: 'true',
    why: 'the check',
  };

  it('accepts a protection that a test notices, and puts the code back', async () => {
    expect(await run([short])).toEqual({
      ok: true,
      text: 'noticed code.mjs · the limit\nBREAKS: 1 of 1\n',
    });
    expect(await readFile(join(repo, 'code.mjs'), 'utf8')).toBe(CODE);
  });

  it('reports a protection that no test notices', async () => {
    const { ok, text } = await run([short, safe]);
    expect(ok).toBe(false);
    expect(text).toContain('NOT NOTICED code.mjs · the check');
    expect(text).toContain('BREAKS: 1 of 2');
    expect(await readFile(join(repo, 'code.mjs'), 'utf8')).toBe(CODE);
  });

  it.each([
    ['is not in the file', { ...short, find: 'nothing' }],
    ['appears twice', { ...short, find: 'text.' }],
    ['does not change', { ...short, replace: '< 5' }],
  ])('refuses a text that %s', async (_case, broken) => {
    const { ok, text } = await run([broken]);
    expect(ok).toBe(false);
    expect(text).toContain('BAD BREAK');
  });

  it('proves nothing with an empty list', async () => {
    expect((await run([])).ok).toBe(false);
  });

  it('stops when the tests already fail', async () => {
    await writeFile(join(repo, 'test.mjs'), 'process.exit(1);\n');
    git('commit', '--quiet', '--all', '--message', 'x');
    expect((await run([short])).text).toContain('fail before any break');
  });

  it('never touches a file that is not committed', async () => {
    await writeFile(join(repo, 'code.mjs'), `${CODE}// new\n`);
    expect((await run([short])).text).toContain('Commit your changes first');
  });
});
