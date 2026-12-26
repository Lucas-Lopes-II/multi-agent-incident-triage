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
    for (const branch of ['main', 'feature/001-x', 'autopilot/001-x']) {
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
    ['a merge with -R before it', 'gh pr -R o/r merge 3'],
    ['a merge with --repo= before it', 'gh pr --repo=o/r merge 3'],
    ['a merge with --repo before pr', 'gh --repo o/r pr merge 3'],
    ['a merge with two options before it', 'gh pr --help=false -R o/r merge 3'],
    ['a pull request closed with -R before close', 'gh pr -R o/r close 3'],
    ['a closed issue', 'gh issue close 3'],
    ['a deleted issue', 'gh issue delete 3 --yes'],
    ['a deleted repository', 'gh repo delete o/r --yes'],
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
    [
      'a "generated with" line after -R',
      'gh pr -R o/r create --title x --body "Generated with Claude Code"',
    ],
    [
      'a "generated with" line in gh pr edit',
      'gh pr edit 3 --body "Generated with Claude Code"',
    ],
    [
      'a "generated with" line in gh pr new',
      'gh pr new --title x --body "Generated with Claude Code"',
    ],
    ['a delete on GitHub', 'gh api --method DELETE repos/o/r/git/refs/heads/x'],
    ['a delete with --method=', 'gh api --method=DELETE repos/o/r/issues/3'],
    [
      'a delete with -X before api',
      'gh -X DELETE api repos/o/r/git/refs/heads/x',
    ],
    [
      'a write with --method= before api',
      'gh --method=PUT api repos/o/r/rulesets/1 -f enforcement=disabled',
    ],
    [
      'a write with --hostname before api',
      'gh --hostname github.com api -X PUT repos/o/r/rulesets/1 -f enforcement=disabled',
    ],
    [
      'a pull request closed with a field before api',
      'gh -f state=closed api -X PATCH repos/o/r/pulls/3',
    ],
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
      'a merge through GraphQL',
      'gh api graphql -f query=\'mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }\'',
    ],
    ['a push to main on two lines', 'git push \\\n  origin main'],
    ['a force push on two lines', 'git push \\\n  --force'],
    [
      'an API write on two lines',
      'gh api repos/o/r/merges \\\n  -f base=main -f head=x',
    ],
    ['a GraphQL call from a file', 'gh api graphql --input change.json'],
    [
      'a file written straight to main',
      'gh api -X PUT repos/o/r/contents/README.md -f message=x -f content=eA== -f branch=main',
    ],
    [
      'a branch merged with the merges endpoint',
      'gh api repos/o/r/merges -f base=main -f head=feature/001-x',
    ],
    [
      'a ref created without a method',
      'gh api repos/o/r/git/refs -f ref=refs/heads/x -f sha=abc',
    ],
    [
      'a body from a file without a method',
      'gh api repos/o/r/rulesets --input rules.json',
    ],
    [
      'a ruleset changed',
      'gh api -X PUT repos/o/r/rulesets/1 -f enforcement=disabled',
    ],
    ['a field glued to its flag', 'gh api repos/o/r/releases -ftag_name=v9'],
    [
      'a pull request moved to another base',
      'gh api -X PATCH repos/o/r/pulls/3 -f base=main',
    ],
    [
      'a pull request edited from a file',
      'gh api -X PATCH repos/o/r/pulls/3 --input edit.json',
    ],
    [
      'a second method after a read',
      'gh api -X GET -X PUT repos/o/r/rulesets/1 -f enforcement=disabled',
    ],
    [
      'a write that names a pull request in a field',
      'gh api -X PATCH repos/o/r/rulesets/1 -f name=/pulls/3',
    ],
    ['a method glued to -i', 'gh api -iX DELETE repos/o/r/git/refs/heads/x'],
    ['a method after =', 'gh api -X=DELETE repos/o/r/git/refs/heads/x'],
    ['a method in a variable', 'gh api -X "$METHOD" repos/o/r/rulesets/1'],
    [
      'a quoted field glued to its flag',
      'gh api repos/o/r/merges -f"base=main" -f"head=x"',
    ],
    [
      'a write that names a comment path in a field',
      'gh api repos/o/r/merges -f base=main -f head=x -f commit_message=repos/o/r/pulls/3/comments',
    ],
    ['a write with -F', 'gh api repos/o/r/merges -F base=main -F head=x'],
    ['a write with --field', 'gh api repos/o/r/merges --field base=main'],
    ['a write with --raw-field', 'gh api repos/o/r/merges --raw-field base=x'],
    ['a write with -if', 'gh api repos/o/r/merges -if base=main'],
    [
      'a reply in a review thread',
      'gh api repos/o/r/pulls/3/comments/9/replies -f body=Fixed',
    ],
    [
      'an edit of something under a pull request',
      'gh api -X PATCH repos/o/r/pulls/3/requested_reviewers -f reviewers=x',
    ],
    [
      'a pull request closed with a field glued to its flag',
      'gh api -X PATCH repos/o/r/pulls/3 -fstate=closed',
    ],
    [
      'a pull request moved with a field glued to its flag',
      'gh api -X PATCH repos/o/r/pulls/3 -Fbase=main',
    ],
    [
      'a pull request closed with --field',
      'gh api -X PATCH repos/o/r/pulls/3 --field state=closed',
    ],
    [
      'a pull request closed with --field=',
      'gh api -X PATCH repos/o/r/pulls/3 --field=state=closed',
    ],
    [
      'a pull request closed with --raw-field',
      'gh api -X PATCH repos/o/r/pulls/3 --raw-field state=closed',
    ],
    [
      'a pull request closed with -if',
      'gh api -X PATCH repos/o/r/pulls/3 -if state=closed',
    ],
    [
      'a pull request closed with a quoted field',
      'gh api -X PATCH repos/o/r/pulls/3 -f "state=closed"',
    ],
    ['a push to master', 'git push origin master'],
    ['a push to a quoted main', 'git push origin "main"'],
    ['a push to a quoted ref of main', "git push origin 'refs/heads/main'"],
    [
      'a push to main after a # inside a word',
      'curl https://x.y/#a && git push origin main',
    ],
    [
      'a push to main after a string with an escaped quote',
      'echo "a \\" b" && git push origin main && echo "c"',
    ],
    [
      'a push to main after a string that continues on the next line',
      'echo "a \\\n b" && git push origin main && echo "c"',
    ],
    [
      'a write after a read that ends with a backslash and a blank line',
      'gh api -X GET repos/o/r \\\n\ngh api repos/o/r/merges -f base=main',
    ],
    [
      'a write after a string with a semicolon',
      "gh api repos/o/r/merges --jq '.a;.b' -f base=main",
    ],
    [
      'a pull request closed with a number read from the API',
      "gh pr close $(gh api repos/o/r/pulls --jq '.[0].number')",
    ],
    [
      'an API write after a comment with an apostrophe',
      "# Let's update the file\ngh api -X PUT 'repos/o/r/contents/README.md' -f message=x",
    ],
    [
      'a push to main after a comment with an apostrophe',
      "# it's ready\ngit push origin main && echo 'ok'",
    ],
    [
      'an API write after a jq filter with a pipe',
      "gh api repos/o/r/merges --jq '.sha|.[0:7]' -f base=main -f head=x",
    ],
    [
      'AI attribution in a pull request edited through the API',
      'gh api -X PATCH repos/o/r/pulls/3 -f body="Generated with Claude Code"',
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
    [
      'a GraphQL query',
      "gh api graphql -f query='{ viewer { login } }'",
      'gh pr view --json',
    ],
    [
      'a quoted GraphQL query',
      'gh api "graphql" -f query=@q.graphql',
      'gh pr view --json',
    ],
    [
      'a read with fields and no method',
      'gh api search/issues -f q=x',
      'add -X GET',
    ],
    [
      'an edit with --input',
      'gh api -X PATCH repos/o/r/pulls/3 --input x.json',
      '-F body=@file',
    ],
    [
      'a comment with its number in a variable',
      'gh api -X POST "repos/o/r/issues/$PR/comments" -f body=x',
      'written out',
    ],
  ])('says what to do instead of %s', (_case, command, advice) => {
    expect(run(command).stderr).toContain(advice);
  });

  it.each([
    ['a commit', 'git commit -m "feat(001): add x"'],
    ['a push', 'git push'],
  ])('blocks %s on main', (_case, command) => {
    expect(run(command, 'main').status).toBe(2);
  });

  it.each([
    ['a push', 'git push -u origin HEAD'],
    ['a pull request', 'npm test && gh pr create --title x'],
    ['an eval run', 'npm run eval'],
    ['the API key', 'node --env-file-if-exists=.env src/cli.ts job.log'],
  ])('blocks %s in a practice run', (_case, command) => {
    expect(run(command, 'autopilot/001-x').status).toBe(2);
    expect(run(command).status).toBe(0);
  });

  it.each([
    ['a commit', 'git commit -m "feat(001): add x"'],
    ['a check', 'npm run eval:grade'],
    ['a preview', 'node src/cli.ts job.log --preview'],
  ])('allows %s in a practice run', (_case, command) => {
    expect(run(command, 'autopilot/001-x').status).toBe(0);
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
    ['a branch that starts with main', 'git push -u origin main-menu'],
    [
      'a comment with -R before it that says merge',
      'gh pr -R o/r comment 3 --body merge',
    ],
    [
      'a push followed by a pull request against main',
      'git push -u origin feature/001-x && gh pr create --base main --title x',
    ],
    [
      'a push from a repository path with a space',
      'git -C "/path with space/repo" push -u origin feature/001-x',
    ],
    ['a pull request edit', 'gh api -X PATCH repos/o/r/pulls/3 -f title=x'],
    [
      'a pull request text from a file',
      "gh api -X PATCH 'repos/{owner}/{repo}/pulls/3' -F body=@body.md",
    ],
    [
      'a review comment with a body from a file',
      "gh api --method POST '/repos/{owner}/{repo}/issues/3/comments' --input comment.json",
    ],
    [
      'a read with --hostname before api',
      'gh --hostname github.com api repos/o/r/pulls/3',
    ],
    ['a read of a ref', 'gh api repos/o/r/git/refs/heads/x'],
    ['a read with fields', 'gh api -X GET search/issues -f q=repo:o/r'],
    ['a read of the headers', 'gh api -X HEAD repos/o/r'],
    [
      'a comment that mentions a force push',
      '# never git push --force here\nnpm test',
    ],
    [
      'a pull request edit that reads the state and the base',
      "gh api -X PATCH repos/o/r/pulls/3 -f title=fix:state=x --jq '{state:.state,base:.base.ref}'",
    ],
    [
      'a search for AI attribution in a pull request',
      "gh api repos/o/r/pulls/3 --jq .body | grep -i 'generated with'",
    ],
    [
      'a comment with an escaped apostrophe that mentions a write',
      "gh pr comment 3 --body 'It'\\''s wrong: gh api -X PUT passes'",
    ],
    [
      'a read with jq and a pipe',
      "gh api 'repos/o/r/contents/docs/testing.md?ref=v2.6.0' --jq .content | base64 -d",
    ],
    [
      'an inline review comment',
      'gh api repos/o/r/pulls/3/comments -f body="Blocker: x" -f commit_id=abc -f path=a.ts -F line=3 -f side=RIGHT',
    ],
  ])('allows %s', (_case, command) => {
    const result = run(command);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it.each([
    ['another name for the command', '{"tool_input":{"script":"npm test"}}'],
    ['no input of the tool', '{}'],
    ['something that is not JSON', 'npm test'],
  ])('refuses a call with %s', (_case, input) => {
    const result = spawnSync(process.execPath, [HOOK], {
      input,
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('a format it does not know');
  });
});
