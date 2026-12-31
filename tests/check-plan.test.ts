import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The script that says which tasks can be built at the same time.
const SCRIPT = join(
  import.meta.dirname,
  '..',
  '.claude',
  'skills',
  'implement',
  'check-plan.js',
);

type Planned = { needs?: string[]; files?: string[] };

describe('check-plan', () => {
  let root = '';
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

  /** Publishes a task list on the feature's branch, as GitHub would have it. */
  async function publish(list: string) {
    await mkdir(join(repo, 'specs', '009-x'), { recursive: true });
    await writeFile(join(repo, 'specs', '009-x', 'tasks.md'), list);
    git('add', '--all');
    git('commit', '--quiet', '--message', 'x');
    git('update-ref', 'refs/remotes/origin/feature/009-x', 'HEAD');
  }

  async function plan(tasks: Record<string, Planned>, checkedAt?: string) {
    await mkdir(join(repo, '.handoff'), { recursive: true });
    await writeFile(
      join(repo, '.handoff', 'parallel-009.json'),
      JSON.stringify({
        checkedAt: checkedAt ?? git('rev-parse', 'HEAD'),
        tasks,
      }),
    );
  }

  function check(task?: string, cwd = repo) {
    const args = [SCRIPT, 'specs/009-x', ...(task === undefined ? [] : [task])];
    const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
    return { ok: result.status === 0, text: result.stdout + result.stderr };
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'check-plan-'));
    repo = join(root, 'main');
    await mkdir(repo);
    git('init', '--quiet');
    await publish(
      [
        '- [x] **T01 · a** — done',
        '- [ ] **T02a · b**',
        '- [ ] **T03 · c**',
        '- [ ] **T04 · d**',
        '- [ ] **T05 · e**\n  - **(maintainer, costs money)** Run it.',
        '',
      ].join('\n'),
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('starts tasks whose needs are merged and whose files are their own', async () => {
    await plan({
      T02a: { needs: ['T01'], files: ['src/b.ts', 'specs/009-x/tasks.md'] },
      T03: { files: ['src/c.ts', 'specs/009-x/tasks.md'] },
      T04: { needs: ['T03'], files: ['src/d.ts', 'specs/009-x/tasks.md'] },
      T05: { needs: ['T04'], files: ['results/'] },
    });
    const { ok, text } = check();
    expect(ok).toBe(true);
    expect(text).toContain('Start now: T02a, T03\n');
    expect(text).toContain('Merge in this order: T02a, T03\n');
    expect(text).toContain('T04 needs T03\n');
    expect(text).toContain('4 tasks are open. This plan needs 3 rounds');
  });

  it.each([
    ['the same file', 'src/b.ts', 'src/b.ts'],
    ['a folder and a file in it', 'evals/', 'evals/run.ts'],
    ['a file and its folder', 'evals/run.ts', 'evals/'],
  ])('never starts two tasks that share %s', async (_case, one, other) => {
    await plan({
      T02a: { files: [one] },
      T03: { files: ['src/c.ts', other] },
      T04: { files: ['src/b.tsx'] },
      T05: { needs: ['T03'], files: ['results/'] },
    });
    const { text } = check();
    expect(text).toContain('Start now: T02a, T04\n');
    expect(text).toContain(`T03 shares ${other} with T02a`);
  });

  it('keeps at most three at once, and counts the ones that run', async () => {
    await publish(
      ['T01', 'T02', 'T03', 'T04', 'T05']
        .map((id) => `- [ ] **${id} · x**\n`)
        .join(''),
    );
    await plan(
      Object.fromEntries(
        ['T01', 'T02', 'T03', 'T04', 'T05'].map((id) => [
          id,
          { files: [`src/${id}.ts`] },
        ]),
      ),
    );
    expect(check().text).toContain('Start now: T01, T02, T03\n');
    git('branch', 'feature/009-x-t04');
    const { text } = check();
    expect(text).toContain('Running: T04\n');
    expect(text).toContain('Start now: T01, T02\n');
    expect(text).toContain('T03 waits: 3 at once is the limit');
  });

  it('leaves the maintainer alone with a task that costs money', async () => {
    await plan({
      T02a: { files: ['src/b.ts'] },
      T03: { needs: ['T05'], files: ['src/c.ts'] },
      T04: { needs: ['T05'], files: ['src/d.ts'] },
      T05: { files: ['results/'] },
    });
    expect(check().text).toContain('T05 is for the maintainer');
    git('branch', 'feature/009-x-t05');
    expect(check().text).toContain('T02a waits for the maintainer in T05');
  });

  it('answers for one task, from its own folder', async () => {
    await plan(
      {
        T02a: { files: ['src/b.ts'] },
        T03: { files: ['src/b.ts'] },
        T04: { needs: ['T03'], files: ['src/d.ts'] },
        T05: { files: ['results/'] },
      },
      'an older commit, because another task was merged meanwhile',
    );
    const folder = join(root, 't02a');
    git('worktree', 'add', '--quiet', '-b', 'feature/009-x-t02a', folder);
    expect(check('T02a', folder)).toEqual({
      ok: true,
      text: 'T02a can run now\n',
    });
    expect(check('T03', folder)).toMatchObject({ ok: false });
    expect(check('T04', folder).text).toBe('T04 needs T03\n');
    expect(check('T01', folder).text).toBe('T01 is not an open task\n');
  });

  it('refuses a plan that is older than the branch', async () => {
    await plan({}, 'abc');
    expect(check()).toMatchObject({ ok: false });
    expect(check().text).toContain('was checked at abc, and the branch moved');
  });

  it('refuses a plan with mistakes', async () => {
    await plan({
      T02a: { needs: ['T99'], files: ['src/*.ts', '../x.ts'] },
      T03: { files: [] },
      T04: { files: ['/etc/x'] },
    });
    const { ok, text } = check();
    expect(ok).toBe(false);
    expect(text).toContain('T02a needs T99, which is not a task');
    expect(text).toContain('T02a names src/*.ts, which is not a path');
    expect(text).toContain('T02a names ../x.ts, which is not a path');
    expect(text).toContain('T03 names no file');
    expect(text).toContain('T04 names /etc/x, which is not a path');
    expect(text).toContain('T05 is not in the plan');
  });

  it('refuses tasks that wait for each other', async () => {
    await plan({
      T02a: { files: ['src/b.ts'] },
      T03: { needs: ['T04'], files: ['src/c.ts'] },
      T04: { needs: ['T03'], files: ['src/d.ts'] },
      T05: { files: ['results/'] },
    });
    expect(check().text).toContain('wait for each other: T03, T04');
  });

  it('asks for the folder of the spec', () => {
    const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Usage');
  });
});
