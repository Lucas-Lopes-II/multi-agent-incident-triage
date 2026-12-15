// Claude Code runs this before every Bash command (see .claude/settings.json), with the call as
// JSON on stdin. Exit code 2 blocks the command and shows the reason to the agent.
// It catches mistakes, it is not a sandbox: a command written to get past a regex will.
// Plain JavaScript, because Claude Code may start it with an older Node than the project's.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';

// `git`, then the global options git accepts before the subcommand (-C <path>, -c k=v, --no-pager,
// --git-dir=...), then the whitespace before the subcommand.
const git = String.raw`\bgit(?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-c\s+\S+|--[\w-]+(?:=\S+)?))*\s+`;
const isCommit = new RegExp(`${git}commit\\b`);
const isPush = new RegExp(`${git}push\\b`);
const AI_ATTRIBUTION =
  /co-authored-by|generated with|claude code|noreply@anthropic\.com|🤖/i;
// The method flag of `gh api`, in the forms -X DELETE, -XDELETE, --method DELETE, --method=DELETE.
const method = (names) =>
  new RegExp(String.raw`(?:-X\s*|--method[\s=]\s*)["']?(?:${names})\b`, 'i');

/**
 * The command without its message text, so the structural rules do not fire on words inside a
 * message: heredoc bodies are dropped and quoted strings with whitespace become "".
 */
function withoutText(command) {
  return command
    .replace(
      /(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[\s\S]*?(\n[ \t]*\3[ \t]*(?:\n|$))/g,
      '$1$4',
    )
    .replace(/"(?:\\.|[^"\\])*"/g, (q) => (/\s/.test(q) ? '""' : q))
    .replace(/'[^']*'/g, (q) => (/\s/.test(q) ? "''" : q));
}

/** Returns why one simple command (no &&, ;, | or newline) must not run, or undefined. */
function reasonForSegment(command, onMain) {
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
    (onMain ||
      (isPush.test(command) &&
        /(?:^|[\s:])(?:refs\/heads\/)?(?:main|master)(?=\s|$|["'])/.test(
          command,
        )))
  ) {
    return 'Work reaches main only through a pull request. Commit and push on your own branch.';
  }
  if (/\bgh\s+api\b/.test(command)) {
    const closesOrMoves =
      method('DELETE').test(command) ||
      (method('PATCH|PUT').test(command) && /\/git\/refs\b/.test(command)) ||
      (method('PATCH').test(command) &&
        /\/(?:pulls|issues)\/\d+(?![\w/])/.test(command) &&
        /\bstate[=:]\s*["']?closed\b/.test(command));
    if (closesOrMoves) {
      return 'Leave closing, moving and deleting things on GitHub to the maintainer.';
    }
  }
  if (/\bgh\s+(?:pr\s+close|issue\s+close|repo\s+delete)\b/.test(command)) {
    return 'Leave closing and deleting things on GitHub to the maintainer.';
  }
  return undefined;
}

/** Returns why the command must not run on this branch, or undefined if it may. */
function reasonToBlock(command, branch) {
  const onMain = branch === 'main' || branch === 'master';
  const structure = withoutText(command);
  for (const segment of structure.split(/&&|\|\||[;|\n]/)) {
    const reason = reasonForSegment(segment, onMain);
    if (reason !== undefined) return reason;
  }
  // The message text is what this rule reads, so it checks the whole command.
  if (
    (isCommit.test(structure) ||
      /\bgh\s+pr\s+(?:create|edit)\b/.test(structure)) &&
    AI_ATTRIBUTION.test(command)
  ) {
    return 'Commit messages and pull request descriptions never mention AI assistance (CLAUDE.md).';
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
