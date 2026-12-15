// Claude Code runs this before every Bash command (see .claude/settings.json), with the call as
// JSON on stdin. Exit code 2 blocks the command and shows the reason to the agent.
// It catches mistakes, it is not a sandbox: a command written to get past a regex will.
// Plain JavaScript, because Claude Code may start it with an older Node than the project's.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const git = String.raw`\bgit(?:\s+-C\s+\S+)?\s+`;
const isCommit = new RegExp(`${git}commit\\b`);
const isPush = new RegExp(`${git}push\\b`);
const AI_ATTRIBUTION =
  /co-authored-by|generated with|claude code|noreply@anthropic\.com|🤖/i;

/** Returns why the command must not run on this branch, or undefined if it may. */
function reasonToBlock(command, branch) {
  const onMain = branch === 'main' || branch === 'master';
  if (
    /\bgh\s+pr\s+merge\b|\/pulls\/\d+\/merge\b/.test(command) ||
    new RegExp(`${git}merge(?![\\w-])`).test(command)
  ) {
    return 'Only the maintainer merges, on GitHub.';
  }
  if (
    new RegExp(`${git}(?:rebase|filter-branch|filter-repo)\\b`).test(command) ||
    new RegExp(`${git}reset\\b.*--hard`).test(command) ||
    (isCommit.test(command) && /--amend\b/.test(command))
  ) {
    return 'No history rewrites: add a new commit instead.';
  }
  if (
    isPush.test(command) &&
    /\s(?:--force\S*|-[a-zA-Z]*f[a-zA-Z]*(?=\s|$)|\+\S)/.test(command)
  ) {
    return 'No force pushes.';
  }
  if (
    (isPush.test(command) || isCommit.test(command)) &&
    (onMain || (isPush.test(command) && /\b(?:main|master)\b/.test(command)))
  ) {
    return 'Work reaches main only through a pull request. Commit and push on your own branch.';
  }
  if (
    (isCommit.test(command) || /\bgh\s+pr\s+(?:create|edit)\b/.test(command)) &&
    AI_ATTRIBUTION.test(command)
  ) {
    return 'Commit messages and pull request descriptions never mention AI assistance (CLAUDE.md).';
  }
  if (
    /\bgh\s+api\b.*(?:-X|--method)\s*DELETE\b/i.test(command) ||
    /\bgh\s+(?:pr\s+close|issue\s+close|repo\s+delete)\b/.test(command)
  ) {
    return 'Leave closing and deleting things on GitHub to the maintainer.';
  }
  return undefined;
}

function currentBranch(cwd) {
  try {
    return execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Not a repository, or a detached HEAD: neither is main.
    return '';
  }
}

const input = JSON.parse(readFileSync(0, 'utf8'));
const command = input?.tool_input?.command;
if (typeof command === 'string') {
  const reason = reasonToBlock(command, currentBranch(input.cwd));
  if (reason !== undefined) {
    process.stderr.write(`Blocked by .claude/hooks/guard-bash.js: ${reason}\n`);
    process.exit(2);
  }
}
