import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The hook that keeps agents from merging, pushing to main or adding AI attribution.
const HOOK = join(
  import.meta.dirname,
  '..',
  '.claude',
  'hooks',
  'guard-bash.js',
);

describe('guard-bash hook', () => {
  const repos: Record<string, string> = {};

  beforeAll(async () => {
    for (const branch of ['main', 'feature/001-x']) {
      const dir = await mkdtemp(join(tmpdir(), 'guard-bash-'));
      execFileSync('git', ['init', '--quiet', '--initial-branch', branch, dir]);
      repos[branch] = dir;
    }
  });

  afterAll(async () => {
    for (const dir of Object.values(repos)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  function run(command: string, branch = 'feature/001-x') {
    const input = {
      tool_name: 'Bash',
      tool_input: { command },
      cwd: repos[branch],
    };
    return spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(input),
      encoding: 'utf8',
    });
  }

  it.each([
    ['a merge on GitHub', 'gh pr merge 3 --squash'],
    ['a merge through the API', 'gh api -X PUT repos/o/r/pulls/3/merge'],
    ['a local merge', 'git merge main'],
    ['a rebase', 'git rebase main'],
    ['a hard reset', 'git reset --hard HEAD~1'],
    ['an amended commit', 'git commit --amend --no-edit'],
    ['a force push', 'git push --force-with-lease'],
    ['a short force push', 'git push -fu origin feature/001-x'],
    ['a push to main', 'git push origin HEAD:main'],
    [
      'a co-author trailer',
      "git commit -m 'x' -m 'Co-Authored-By: Claude <noreply@anthropic.com>'",
    ],
    [
      'a "generated with" line',
      'gh pr create --title x --body "Generated with Claude Code"',
    ],
    ['a delete on GitHub', 'gh api --method DELETE repos/o/r/git/refs/heads/x'],
  ])('blocks %s', (_case, command) => {
    const result = run(command);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/^Blocked by/);
  });

  it.each([
    ['a commit', 'git commit -m "feat(001): add x"'],
    ['a push', 'git push'],
  ])('blocks %s on main', (_case, command) => {
    expect(run(command, 'main').status).toBe(2);
  });

  it.each([
    ['a push of the own branch', 'git push -u origin feature/001-x'],
    [
      'a commit',
      "git commit -F - <<'EOF'\nfeat(001): add x\n\nRefs: spec 001\nEOF",
    ],
    [
      'a review comment signed as Claude',
      'gh pr comment 3 --body "LGTM. _Reviewed by Claude_"',
    ],
    [
      'a read-only git command',
      'git log --no-merges && git merge-base main HEAD',
    ],
    ['any other command', 'npm test'],
  ])('allows %s', (_case, command) => {
    const result = run(command);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});
