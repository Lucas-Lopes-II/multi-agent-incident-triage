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
    ['a delete with --method=', 'gh api --method=DELETE repos/o/r/issues/3'],
    ['a delete with -XDELETE', 'gh api -XDELETE repos/o/r/git/refs/heads/x'],
    [
      'a branch moved with PATCH',
      'gh api -X PATCH repos/o/r/git/refs/heads/x -f sha=abc',
    ],
    [
      'a branch moved with PUT',
      'gh api --method=PUT repos/o/r/git/refs/heads/x -f sha=abc',
    ],
    [
      'a pull request closed through the API',
      'gh api -X PATCH repos/o/r/pulls/3 -f state=closed',
    ],
    [
      'an issue closed through the API',
      'gh api --method PATCH repos/o/r/issues/3 --field state=closed',
    ],
    [
      'a force push after -C with a quoted path with a space',
      'git -C "/path with space/repo" push --force',
    ],
    [
      'a merge after -C with a single-quoted path with a space',
      "git -C '/path with space/repo' merge main",
    ],
    ['a rebase after -c', 'git -c core.editor=true rebase main'],
    ['a hard reset after --no-pager', 'git --no-pager reset --hard HEAD~1'],
    [
      'a push to main after --git-dir',
      'git --git-dir=/x/.git push origin HEAD:main',
    ],
    [
      'a co-author trailer after a quoted -C path',
      'git -C "/a b/repo" commit -m x -m "Co-Authored-By: Claude <x>"',
    ],
    [
      'a force push after a commit message that mentions merge',
      'git commit -m "gh pr merge" && git push --force',
    ],
    [
      'a co-author trailer in a heredoc',
      "git commit -F - <<'EOF'\nfix: x\n\nCo-Authored-By: Claude <x>\nEOF",
    ],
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
    [
      'a commit whose message mentions a merge',
      "git commit -F - <<'EOF'\nchore: turn on the guard\n\nBlocks gh pr merge and git push --force.\nEOF",
    ],
    [
      'a commit message that mentions a rebase',
      'git commit -m "fix: no git rebase here"',
    ],
    ['a branch with main in its name', 'git push -u origin fix/main-menu'],
    [
      'a push followed by a pull request against main',
      'git push -u origin feature/001-x && gh pr create --base main --title x',
    ],
    [
      'a push from a repository path with a space',
      'git -C "/path with space/repo" push -u origin feature/001-x',
    ],
    ['a pull request edit', 'gh api -X PATCH repos/o/r/pulls/3 -f title=x'],
    ['a read of a ref', 'gh api repos/o/r/git/refs/heads/x'],
  ])('allows %s', (_case, command) => {
    const result = run(command);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});
