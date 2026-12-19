import { execFileSync } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';

// Lists what a merge lost. Resolving a conflict by hand is where work disappears without a sound: a
// line that one side added is gone, or a line that one side removed is back. The tests may not
// notice, so each line of this list needs a reason.

const merge = process.argv[2];
if (!merge) {
  console.error('Usage: node check-merge.js <merge commit>');
  process.exit(1);
}

const git = (...args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

const sides = git('rev-parse', `${merge}^@`).trim().split('\n');
if (sides.length !== 2) {
  console.error(`${merge} is not a merge of two branches`);
  process.exit(1);
}
const base = git('merge-base', ...sides).trim();

/** The lines of a file, without indentation, because a formatter can change it. */
function linesOf(commit, path) {
  try {
    const lines = git('show', `${commit}:${path}`).split('\n');
    return new Set(lines.map((line) => line.trim()));
  } catch {
    // The file doesn't exist there.
    return new Set();
  }
}

const problems = [];
for (const side of sides) {
  const paths = git('diff', '--name-only', '--no-renames', '-z', base, side);
  for (const path of paths.split('\0').filter(Boolean)) {
    const before = linesOf(base, path);
    const wanted = linesOf(side, path);
    // Fixes made after the merge count, so the result is always HEAD.
    const result = linesOf('HEAD', path);
    for (const line of wanted) {
      if (!before.has(line) && !result.has(line)) {
        problems.push(`LOST ${path}: ${line}`);
      }
    }
    for (const line of before) {
      if (!wanted.has(line) && result.has(line)) {
        problems.push(`CAME BACK ${path}: ${line}`);
      }
    }
  }
}

console.log(problems.join('\n') || 'OK: both sides are in the result');
process.exitCode = problems.length > 0 ? 1 : 0;
