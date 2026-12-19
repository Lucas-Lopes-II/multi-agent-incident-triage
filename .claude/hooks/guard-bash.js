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

// `gh api` with a method, in the forms -X PUT, -XPUT, -X=PUT, -iX PUT, --method PUT, --method=PUT.
const METHOD = /\s(?:-i?X|--method(?=[\s=]))[\s=]*["']?([^\s"']*)/g;
// Without a method, gh sends a POST as soon as the call has a field or a body.
const BODY = /\s(?:-i?[fF]|--(?:raw-)?field\b|--input\b)/;
const REPO_PATH = String.raw`\s["']?/?repos/[^\s/]+/[^\s/]+`;
const isCommentPath = new RegExp(
  String.raw`${REPO_PATH}/(?:pulls|issues)/\d+/comments(?=["'\s]|$)`,
);
const isPullRequestPath = new RegExp(
  String.raw`${REPO_PATH}/pulls/\d+(?=["'\s]|$)`,
);

/**
 * Returns why one `gh api` call must not run, or undefined. It lists the writes that the workflow
 * needs and refuses the rest, because GitHub has too many ways to change something to list them.
 * GraphQL is refused too: every call is a POST, also one that only reads.
 */
function reasonForApiCall(command) {
  const named = [...command.matchAll(METHOD)].map((m) => m[1].toUpperCase());
  if (named.length > 1) {
    return 'Give the method once: gh uses the last one.';
  }
  const method = named[0] ?? (BODY.test(command) ? 'POST' : 'GET');
  if (method === 'GET') return undefined;
  if (method === 'POST' && isCommentPath.test(command)) return undefined;
  if (method === 'PATCH' && isPullRequestPath.test(command)) {
    if (/\s--input\b/.test(command)) {
      return 'Edit a pull request with fields, such as -F body=@file: this hook cannot read what --input sends.';
    }
    if (!/\b(?:state|base)[=:]/.test(command)) return undefined;
  }
  return 'Agents only read through gh api, comment on a pull request or edit its text. Leave other changes on GitHub to the maintainer.';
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
    return reasonForApiCall(command);
  }
  if (/\bgh\s+(?:pr\s+close|issue\s+close|repo\s+delete)\b/.test(command)) {
    return 'Leave closing and deleting things on GitHub to the maintainer.';
  }
  return undefined;
}

/** Returns why the command must not run on this branch, or undefined if it may. */
function reasonToBlock(command, branch) {
  const onMain = branch === 'main' || branch === 'master';
  // A backslash at the end of a line continues the command, so the line break is not a separator.
  const structure = withoutText(command).replace(/\\\n\s*/g, ' ');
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
