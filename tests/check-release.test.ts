import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The script that checks, before a release, what code can check.
const SCRIPT = join(
  import.meta.dirname,
  '..',
  '.claude',
  'skills',
  'implement',
  'check-release.js',
);

const READY = {
  'specs/009-x/tasks.md': '- [x] **T01 · a** — a\n- [ ] **T02 · Version**\n',
  'src/cli.ts':
    "import { b } from './b.ts';\nexport const key = env.API_KEY;\n",
  'src/b.ts': 'export const b = 1;\n',
  'src/other.ts': 'export const other = 1;\n',
  'evals/009-x/run.ts': "import { key } from '../../src/cli.ts';\n",
  'evals/009-x/results/one.json': '{}\n',
  'README.md':
    'Run `npm run eval`, `npm test` or `node src/cli.ts x.log`.\n[Tasks](specs/009-x/tasks.md), [web](https://example.com/x)\n```json\n{ "do": "npm run migrate" }\n```\n',
  'docs/a.md': '[next to it](b.md)\n',
  'docs/b.md': 'Run `node src/cli.ts`.\n',
  'src/b.test.ts': 'env.ONLY_IN_A_TEST;\n',
  '.env.example': '# The key\nAPI_KEY=x\n',
  'CHANGELOG.md':
    '# Changelog\n\n## [Unreleased]\n\n- x\n\n## [0.1.0]\n\n- y\n',
  'package.json': '{ "version": "0.1.0", "scripts": { "eval": "x" } }\n',
  'package-lock.json': '{ "version": "0.1.0" }\n',
};

describe('check-release', () => {
  let repo = '';

  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd: repo,
      },
    );

  /** Commits the files, and returns what the script says. */
  async function check(files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
    }
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '--message', 'x');
    const result = spawnSync(process.execPath, [SCRIPT, 'specs/009-x'], {
      cwd: repo,
      encoding: 'utf8',
    });
    return `${String(result.status)} ${result.stdout}${result.stderr}`;
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'check-release-'));
    git('init', '--quiet');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('accepts a spec with only its last task open', async () => {
    expect(await check(READY)).toBe('0 OK: now the auditors can start\n');
  });

  it.each([
    ['src/b.ts', 'code that the eval imports through another file'],
    ['prompts/x.md', 'a prompt'],
  ])('finds scores older than %s, %s', async (path) => {
    await check(READY);
    expect(await check({ [path]: 'new\n' })).toBe(
      `1 The scores of evals/009-x are older than ${path}\n`,
    );
    expect(await check({ 'evals/009-x/results/two.json': '{}\n' })).toMatch(
      /^0/,
    );
  });

  it('ignores a change in code that the eval does not use', async () => {
    await check(READY);
    expect(await check({ 'src/other.ts': 'new\n' })).toMatch(/^0/);
  });

  it.each([
    [
      'an open task',
      { 'specs/009-x/tasks.md': '- [ ] **T01 · a**\n- [ ] **T02 · b**\n' },
      'Still open: T01 · a',
    ],
    [
      'a script that does not exist',
      { 'CLAUDE.md': 'npm run evals' },
      'CLAUDE.md: no script evals',
    ],
    [
      'a command with a wrong file',
      { 'docs/a.md': '`node --env-file=.env src/clii.ts`' },
      'docs/a.md: no file src/clii.ts',
    ],
    [
      'a broken link',
      { 'docs/a.md': '[b](../b.md#part)' },
      'docs/a.md: no file ../b.md',
    ],
    [
      'a variable without an example',
      { 'src/b.ts': 'env.NEW_ONE' },
      '.env.example misses NEW_ONE',
    ],
    [
      'an example that no code reads',
      { '.env.example': 'API_KEY=x\nOLD_ONE=x\n' },
      'No code reads OLD_ONE',
    ],
    [
      'two versions',
      { 'package-lock.json': '{ "version": "0.0.9" }' },
      'different versions',
    ],
    [
      'a changelog without news',
      { 'CHANGELOG.md': '## [Unreleased]\n\n## [0.1.0]\n\n- y\n' },
      'nothing under Unreleased',
    ],
  ])('finds %s', async (_case, files, problem) => {
    const text = await check({ ...READY, ...files });
    expect(text).toMatch(/^1/);
    expect(text).toContain(problem);
  });

  it('finds an eval that never ran', async () => {
    const text = await check({ ...READY, 'evals/010-y/run.ts': '' });
    expect(text).toContain('evals/010-y has no results');
  });
});
