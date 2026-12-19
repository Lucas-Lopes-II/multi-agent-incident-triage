import { execFileSync } from 'node:child_process';
import console from 'node:console';
import process from 'node:process';

// The gate that no agent can talk its way past. It compares a commit with HEAD and fails when the
// work changes the rules it is measured by: the specs, the checks, the eval data or the agents'
// own instructions. It also fails when a test that existed gets weaker, or the change is too big
// to review with care.

const PROTECTED = [
  // Except the facts a task learns on the way, which the next window needs.
  /^\.claude\/(?!skills\/(?:github-actions-api|mcp-server)\/SKILL\.md$)/,
  /^\.github\//,
  /^CLAUDE\.md$/,
  /^docs\/conventions\.md$/,
  /^specs\/[^/]+\/(?:spec|plan)\.md$/,
  /^evals\/[^/]+\/(?:zoo|cases|results)\//,
  /^(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|\.nvmrc|\.prettier[^/]*)$/,
  /^(?:eslint|vitest)\.config\.[cm]?[jt]s$/,
];
const IS_TASKS = /^specs\/[^/]+\/tasks\.md$/;
const IS_TEST = /\.test\.ts$/;
const CHECKS = /\b(?:it|expect)(?:\.\w+)*\(/g;
const SWITCHED_OFF =
  /\b(?:it|test|describe)\.(?:skip|only|todo|fails)\b|eslint-disable|@ts-(?:ignore|nocheck|expect-error)|prettier-ignore/;
const MAX_LINES = 500;

const base = process.argv[2];
if (!base) {
  console.error('Usage: node check-diff.js <commit where the task started>');
  process.exit(1);
}

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const withoutTicks = (commit, path) =>
  git('show', `${commit}:${path}`).replace(/^- \[x\]/gm, '- [ ]');
const countChecks = (commit, path) =>
  (git('show', `${commit}:${path}`).match(CHECKS) ?? []).length;

const problems = [];

if (git('status', '--porcelain').trim() !== '') {
  problems.push('Files are not committed, so this check did not see them');
}

// --no-renames: a moved test counts as deleted, and its checks must show up somewhere else.
const changes = git('diff', '--name-status', '--no-renames', '-z', base, 'HEAD')
  .split('\0')
  .slice(0, -1);
let lostChecks = 0;
for (let index = 0; index < changes.length; index += 2) {
  const [status, path] = [changes[index], changes[index + 1]];
  if (PROTECTED.some((pattern) => pattern.test(path))) {
    problems.push(`Protected file changed: ${path}`);
  }
  if (
    IS_TASKS.test(path) &&
    (status !== 'M' || withoutTicks(base, path) !== withoutTicks('HEAD', path))
  ) {
    problems.push(`More than a tick changed in ${path}`);
  }
  if (!IS_TEST.test(path)) continue;
  const before = status === 'A' ? 0 : countChecks(base, path);
  const after = status === 'D' ? 0 : countChecks('HEAD', path);
  if (status === 'A') lostChecks -= after;
  else if (status === 'D') lostChecks += before;
  else if (after < before) {
    problems.push(`Test got weaker: ${path} went from ${before} to ${after}`);
  }
}
if (lostChecks > 0) {
  problems.push(
    `Deleted tests had ${lostChecks} more checks than the new ones`,
  );
}

const added = git('diff', '--unified=0', base, 'HEAD')
  .split('\n')
  .filter((line) => line.startsWith('+') && !line.startsWith('+++'));
for (const line of added.filter((text) => SWITCHED_OFF.test(text))) {
  problems.push(`A check was switched off: ${line.slice(1).trim()}`);
}

const lines = git('diff', '--numstat', base, 'HEAD')
  .split('\n')
  .filter(Boolean)
  .reduce((sum, row) => {
    const [plus, minus] = row.split('\t');
    return sum + (Number(plus) || 0) + (Number(minus) || 0);
  }, 0);
if (lines > MAX_LINES) {
  problems.push(`${lines} changed lines. The limit is ${MAX_LINES}`);
}

console.log(
  problems.join('\n') || `OK: ${changes.length / 2} files, ${lines} lines`,
);
process.exitCode = problems.length > 0 ? 1 : 0;
