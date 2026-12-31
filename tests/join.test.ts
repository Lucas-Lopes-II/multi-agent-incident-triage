import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The scripts that join tasks built at the same time and say what a merge lost.
const SKILL = join(import.meta.dirname, '..', '.claude', 'skills', 'implement');

const FEATURE = 'feature/009-x';

describe('joining tasks', { timeout: 60_000 }, () => {
  let repo = '';

  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
      {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();

  /** Commits files on a branch that starts at `from`, and publishes it like GitHub would. */
  async function publish(
    branch: string,
    from: string,
    files: Record<string, string>,
  ) {
    git('switch', '--quiet', '--force-create', branch, from);
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
    }
    git('add', '--all');
    git('commit', '--quiet', '--message', 'x');
    git('update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
  }

  function run(script: string, ...args: string[]) {
    const result = spawnSync(process.execPath, [join(SKILL, script), ...args], {
      cwd: repo,
      encoding: 'utf8',
    });
    return { ok: result.status === 0, text: result.stdout + result.stderr };
  }

  const start = {
    '.gitignore': '.handoff/\n',
    'limits.js': 'export const a = 1;\n\n\n\n\nexport const b = 1;\n',
    'package.json': JSON.stringify({
      name: 'x',
      scripts: {
        'format:check': 'node -e 0',
        lint: 'node -e 0',
        typecheck: 'node -e 0',
        // It fails only when both tasks are there.
        test: `node -e "const f=require('fs').existsSync;process.exit(f('one.js')&&f('bad.js')?1:0)"`,
      },
    }),
    'package-lock.json': JSON.stringify({
      name: 'x',
      lockfileVersion: 3,
      packages: {},
    }),
  };

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'join-test-'));
    git('init', '--quiet');
    await writeFile(join(repo, 'x'), '');
    git('add', '--all');
    git('commit', '--quiet', '--message', 'x');
    await publish(FEATURE, 'HEAD', start);
    await publish(`${FEATURE}-t01`, FEATURE, { 'one.js': '1\n' });
  });

  afterEach(async () => {
    const place = git('worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .slice(1);
    for (const line of place) {
      await rm(line.slice('worktree '.length), {
        recursive: true,
        force: true,
      });
    }
    await rm(repo, { recursive: true, force: true });
  });

  describe('join.js', () => {
    it('joins two tasks, runs the checks and moves no branch', async () => {
      await publish(`${FEATURE}-t02`, FEATURE, { 'two.js': '2\n' });
      const before = git('for-each-ref');
      const { ok, text } = run('join.js', 'specs/009-x', 'T01', 'T02');
      expect(text).toContain('passed test');
      expect(ok).toBe(true);
      expect(git('for-each-ref')).toBe(before);
      const range = /Range: (\S+)/.exec(text)?.[1] ?? '';
      expect(git('diff', '--name-only', range)).toBe('one.js\ntwo.js');
    });

    it('fails when each task is fine and both together are not', async () => {
      await publish(`${FEATURE}-t02`, FEATURE, { 'bad.js': '2\n' });
      const { ok, text } = run('join.js', 'specs/009-x', 'T01', 'T02');
      expect(ok).toBe(false);
      expect(text).toContain('FAILED test');
      expect(text).toContain('passed lint');
    });

    it('names the task and the file of a conflict', async () => {
      await publish(`${FEATURE}-t02`, FEATURE, { 'one.js': 'other\n' });
      const { ok, text } = run('join.js', 'specs/009-x', 'T01', 'T02');
      expect(ok).toBe(false);
      expect(text).toBe('CONFLICT in T02: one.js\n');
    });

    it('tells which files were not in the plan', async () => {
      await publish(`${FEATURE}-t02`, FEATURE, {
        'one.js': 'other\n',
        'two/x.js': '2\n',
      });
      await mkdir(join(repo, '.handoff'));
      await writeFile(
        join(repo, '.handoff', 'parallel-009.json'),
        JSON.stringify({
          tasks: { T01: { files: ['one.js'] }, T02: { files: ['two/'] } },
        }),
      );
      const { text } = run('join.js', 'specs/009-x', 'T01', 'T02');
      expect(text).toContain('T02 touched files outside its plan: one.js\n');
      expect(text).not.toContain('T01 touched');
    });

    it('needs two tasks', () => {
      expect(run('join.js', 'specs/009-x', 'T01').text).toContain('Usage');
    });
  });

  describe('check-merge.js', () => {
    const both = 'export const a = 2;\n\n\n\n\nexport const b = 2;\n';

    /** Merges a task that changed `b` into one that changed `a`, with the given result. */
    async function merge(result: string) {
      await publish(`${FEATURE}-t02`, FEATURE, {
        'limits.js': start['limits.js'].replace('b = 1', 'b = 2'),
      });
      await publish(`${FEATURE}-t03`, FEATURE, {
        'limits.js': start['limits.js'].replace('a = 1', 'a = 2'),
      });
      git('merge', '--quiet', '--no-commit', '--no-ff', `${FEATURE}-t02`);
      await writeFile(join(repo, 'limits.js'), result);
      git('commit', '--quiet', '--all', '--message', 'merge');
      return git('rev-parse', 'HEAD');
    }

    it('accepts a merge that keeps both sides', async () => {
      const commit = await merge(both.replaceAll('export', '  export'));
      expect(run('check-merge.js', commit).ok).toBe(true);
    });

    it('lists what one side changed and the result lost', async () => {
      const commit = await merge(both.replace('b = 2', 'b = 1'));
      const { ok, text } = run('check-merge.js', commit);
      expect(ok).toBe(false);
      expect(text).toContain('LOST limits.js: export const b = 2;');
      expect(text).toContain('CAME BACK limits.js: export const b = 1;');
      await writeFile(join(repo, 'limits.js'), both);
      git('commit', '--quiet', '--all', '--message', 'fix');
      expect(run('check-merge.js', commit).ok).toBe(true);
    });

    it('refuses a commit that is not a merge', () => {
      expect(run('check-merge.js', 'HEAD').text).toContain('is not a merge');
    });
  });
});
