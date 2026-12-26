// Claude Code runs this before every Bash command (see .claude/settings.json), with the call as
// JSON on stdin. Exit code 2 blocks the command and shows the reason to the agent.
// It catches mistakes, it is not a sandbox: a command written to get past a regex will. It does not
// look inside a quoted `"$(…)"`, `bash -c '…'` or a script given to `bash`.
// Plain JavaScript, because Claude Code may start it with an older Node than the project's.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';

// `git`, then the global options git accepts before the subcommand (-C <path>, -c k=v, --no-pager,
// --git-dir=...), then the whitespace before the subcommand.
const git = String.raw`\bgit(?:\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)|-c\s+\S+|--[\w-]+(?:=\S+)?))*\s+`;
const isCommit = new RegExp(`${git}commit\\b`);
const isPush = new RegExp(`${git}push\\b`);

// gh accepts options before each of its words: `gh -R o/r pr merge`, `gh pr --repo=o/r merge`.
const GH_OPTIONS = String.raw`(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+`;
/** Matches `gh <group> <command>`. Each one may be a list, such as `close|delete`. */
function ghCommand(group, command) {
  return new RegExp(
    String.raw`\bgh${GH_OPTIONS}(?:${group})${GH_OPTIONS}(?:${command})\b`,
  );
}
const callsApi = new RegExp(String.raw`\bgh${GH_OPTIONS}api\b`);
const mergesPullRequest = ghCommand('pr', 'merge');
const closesOrDeletes = ghCommand('pr|issue|repo', 'close|delete');
// `new` is another name that gh has for `create`.
const writesPullRequest = ghCommand('pr', 'create|new|edit');

const AI_ATTRIBUTION =
  /co-authored-by|generated with|claude code|noreply@anthropic\.com|🤖/i;

// In the order a shell reads them: a line that continues, an escape, a string, a comment.
const SHELL_TEXT =
  /\\\n[ \t]*|\\.|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|(?<=^|\s)#[^\n]*/gm;

/**
 * The command without its message text, so the structural rules do not fire on words inside a
 * message. Heredoc bodies and comments are dropped, quoted strings with whitespace or a separator
 * become "", and a command that continues on the next line becomes one line.
 */
function withoutText(command) {
  return command
    .replace(
      /(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)[\s\S]*?(\n[ \t]*\3[ \t]*(?:\n|$))/g,
      '$1$4',
    )
    .replace(SHELL_TEXT, (text) => {
      if (text.startsWith('\\\n')) return ' ';
      if (text.startsWith('#')) return '';
      return /^["'][\s\S]*[\s;|]/.test(text) ? '""' : text;
    });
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
const CLOSES_OR_MOVES =
  /\s(?:-i?[fF]|--(?:raw-)?field)[\s=]*["']?(?:state|base)\b/;

/** The methods that one `gh api` call names. gh uses the last one. */
function namedMethods(command) {
  return [...command.matchAll(METHOD)].map((m) => m[1].toUpperCase());
}

/**
 * Returns why one `gh api` call must not run, or undefined. It lists the writes that the workflow
 * needs and refuses the rest, because GitHub has too many ways to change something to list them.
 */
function reasonForApiCall(command) {
  const named = namedMethods(command);
  if (named.length > 1) {
    return 'Give the method once: gh uses the last one.';
  }
  const method = named[0] ?? (BODY.test(command) ? 'POST' : 'GET');
  if (method === 'GET' || method === 'HEAD') return undefined;
  if (method === 'POST' && isCommentPath.test(command)) return undefined;
  if (method === 'PATCH' && isPullRequestPath.test(command)) {
    if (/\s--input\b/.test(command)) {
      return 'Edit a pull request with fields, such as -F body=@file: this hook cannot read what --input sends.';
    }
    if (!CLOSES_OR_MOVES.test(command)) return undefined;
  }
  if (/\s["']?graphql\b/.test(command)) {
    return 'Read with the REST API or gh pr view --json: this hook cannot tell a GraphQL query from a change.';
  }
  return (
    'Agents only read through gh api, comment on a pull request or edit its text, with the repository and the number written out. ' +
    (named.length === 0
      ? 'For a read with fields, add -X GET: gh sends it as a POST. '
      : '') +
    'Leave other changes on GitHub to the maintainer.'
  );
}

/** Returns why one simple command (no &&, ;, | or newline) must not run, or undefined. */
function reasonForSegment(command, onMain) {
  if (
    mergesPullRequest.test(command) ||
    /\/pulls\/\d+\/merge\b/.test(command) ||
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
        /(?:^|[\s:"'])(?:refs\/heads\/)?(?:main|master)(?=\s|$|["'])/.test(
          command,
        )))
  ) {
    return 'Work reaches main only through a pull request. Commit and push on your own branch.';
  }
  if (closesOrDeletes.test(command)) {
    return 'Leave closing and deleting things on GitHub to the maintainer.';
  }
  if (callsApi.test(command)) return reasonForApiCall(command);
  return undefined;
}

/** Returns why a command must not run in a practice run of /autopilot, or undefined. */
function reasonInPractice(command) {
  if (isPush.test(command) || /\bgh\s/.test(command)) {
    return 'A practice run stays on this computer: no pushes and nothing on GitHub.';
  }
  if (/\bnpm\s+run\s+eval(?![\w:-])|--env-file/.test(command)) {
    return 'A practice run never spends money.';
  }
  return undefined;
}

/** Returns why the command must not run on this branch, or undefined if it may. */
function reasonToBlock(command, branch) {
  const onMain = branch === 'main' || branch === 'master';
  const inPractice = branch.startsWith('autopilot/');
  const structure = withoutText(command);
  const segments = structure.split(/&&|\|\||[;|\n]/);
  for (const segment of segments) {
    const reason =
      reasonForSegment(segment, onMain) ??
      (inPractice ? reasonInPractice(segment) : undefined);
    if (reason !== undefined) return reason;
  }
  // The message text is what this rule reads, so it checks the whole command.
  if (
    (isCommit.test(structure) ||
      writesPullRequest.test(structure) ||
      segments.some(
        (segment) =>
          isPullRequestPath.test(segment) &&
          namedMethods(segment).includes('PATCH'),
      )) &&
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

/** Returns why this call must not run. A guard that doesn't understand a call refuses it. */
function reasonForCall(text) {
  try {
    const input = JSON.parse(text);
    if (typeof input.tool_input.command === 'string') {
      return reasonToBlock(input.tool_input.command, currentBranch(input.cwd));
    }
  } catch {
    // The same answer as for a call without a command.
  }
  return 'This call has a format it does not know. Tell the maintainer to run `node .claude/hooks/check-contract.js`.';
}

const reason = reasonForCall(readFileSync(0, 'utf8'));
if (reason !== undefined) {
  process.stderr.write(`Blocked by .claude/hooks/guard-bash.js: ${reason}\n`);
  process.exit(2);
}
