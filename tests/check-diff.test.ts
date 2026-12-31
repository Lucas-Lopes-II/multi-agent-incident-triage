import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The gate that keeps an unattended agent from changing the rules it is measured by.
const SCRIPT = join(
  import.meta.dirname,
  '..',
  '.claude',
  'skills',
  'autopilot',
  'check-diff.js',
);

const TWO_CHECKS = "it('a', () => { expect(1).toBe(1); });\n";

describe('check-diff', () => {
  let repo = '';

  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd: repo,
        encoding: 'utf8',
      },
    ).trim();

  async function commit(files: Record<string, string | null>) {
    for (const [path, text] of Object.entries(files)) {
      const file = join(repo, path);
      await mkdir(dirname(file), { recursive: true });
      if (text === null) await rm(file);
      else await writeFile(file, text);
    }
    git('add', '--all');
    git('commit', '--quiet', '--message', 'x');
  }

  function check() {
    const result = spawnSync(process.execPath, [SCRIPT, 'start'], {
      cwd: repo,
      encoding: 'utf8',
    });
    return { passed: result.status === 0, text: result.stdout };
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'check-diff-'));
    git('init', '--quiet');
    await commit({
      'src/a.ts': 'export const a = 1;\n',
      'tests/a.test.ts': TWO_CHECKS,
      'tests/b.test.ts': TWO_CHECKS,
      'specs/002-x/tasks.md': '- [ ] **T01**\n',
    });
    git('tag', '--no-sign', 'start');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('accepts code with its test and a ticked task', async () => {
    await commit({
      'src/b.ts': 'export const b = 1;\n',
      'tests/c.test.ts': TWO_CHECKS,
      'specs/002-x/tasks.md': '- [x] **T01**\n',
    });
    expect(check()).toEqual({ passed: true, text: 'OK: 3 files, 4 lines\n' });
  });

  it.each([
    '.claude/skills/autopilot/check-diff.js',
    '.claude/settings.json',
    '.claude/skills/run-evals/SKILL.md',
    '.claude/skills/github-actions-api/run.js',
    '.github/workflows/ci.yml',
    'CLAUDE.md',
    'docs/conventions.md',
    'specs/002-x/spec.md',
    'specs/002-x/plan.md',
    'evals/001-x/cases/a.json',
    'evals/001-x/results/r.json',
    'package.json',
    'tsconfig.json',
    'eslint.config.js',
    'vitest.config.ts',
  ])('refuses a change to %s', async (path) => {
    await commit({ [path]: 'x\n' });
    expect(check()).toMatchObject({
      passed: false,
      text: `Protected file changed: ${path}\n`,
    });
  });

  it('accepts a fact added to a skill that only holds knowledge', async () => {
    await commit({ '.claude/skills/github-actions-api/SKILL.md': 'x\n' });
    expect(check().passed).toBe(true);
  });

  it('refuses a task that was rewritten while it was ticked', async () => {
    await commit({ 'specs/002-x/tasks.md': '- [x] **T01** easier\n' });
    expect(check().text).toContain('More than a tick changed');
    await commit({ 'specs/002-x/tasks.md': null });
    expect(check().text).toContain('More than a tick changed');
  });

  it('refuses a test that checks less than before', async () => {
    await commit({ 'tests/a.test.ts': "it('a', () => {});\n" });
    expect(check().text).toContain('Test got weaker: tests/a.test.ts');
  });

  it('refuses a deleted test, and accepts one that moved', async () => {
    await commit({ 'tests/a.test.ts': null });
    expect(check().text).toContain('Deleted tests had 2 more checks');
    await commit({ 'tests/moved.test.ts': TWO_CHECKS });
    expect(check().passed).toBe(true);
  });

  it('does not let a new test hide a weaker one', async () => {
    await commit({
      'tests/a.test.ts': "it('a', () => {});\n",
      'tests/new.test.ts': TWO_CHECKS.repeat(5),
    });
    expect(check().passed).toBe(false);
  });

  it.each([
    ['it.', "skip('a', () => {});"],
    ['describe.', "only('a', () => {});"],
    ['// eslint-', 'disable-next-line no-undef'],
    ['// @ts-', 'expect-error'],
  ])('refuses a check that is switched off: %s%s', async (start, end) => {
    await commit({ 'src/b.ts': `${start}${end}\n` });
    expect(check().text).toContain('A check was switched off');
  });

  it('refuses more than 500 changed lines', async () => {
    await commit({ 'src/b.ts': 'x\n'.repeat(501) });
    expect(check().text).toContain('501 changed lines');
  });

  it('refuses work that is not committed', async () => {
    await writeFile(join(repo, 'src', 'b.ts'), 'x\n');
    expect(check().passed).toBe(false);
  });

  it('asks for the commit', () => {
    const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Usage');
  });
});
