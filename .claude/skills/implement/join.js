import { execFileSync, spawnSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';

// Joins the branches of tasks that were built at the same time, in a throwaway folder, and runs the
// four checks there. It never touches a branch: git calculates the merges, and nothing points to
// them. Only the maintainer merges for real.

const CHECKS = ['format:check', 'lint', 'typecheck', 'test'];

const [folder = '', ...ids] = process.argv.slice(2);
const spec = basename(folder);
if (!/^\d{3}-/.test(spec) || ids.length < 2) {
  console.error('Usage: node join.js specs/NNN-short-name <task id> <task id>');
  process.exit(1);
}

const who = { NAME: 'join', EMAIL: 'join@localhost' };
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: who.NAME,
  GIT_AUTHOR_EMAIL: who.EMAIL,
  GIT_COMMITTER_NAME: who.NAME,
  GIT_COMMITTER_EMAIL: who.EMAIL,
};
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', env }).trim();
const feature = `origin/feature/${spec}`;
const branchOf = (id) => `${feature}-${id.toLowerCase()}`;

/** The files that the plan gives to a task, or undefined when there is no plan. */
function plannedFiles(id) {
  const main = dirname(
    git('rev-parse', '--path-format=absolute', '--git-common-dir'),
  );
  const path = join(main, '.handoff', `parallel-${spec.slice(0, 3)}.json`);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')).tasks[id]?.files;
}

for (const id of ids) {
  const planned = plannedFiles(id);
  if (planned === undefined) continue;
  const outside = git('diff', '--name-only', `${feature}...${branchOf(id)}`)
    .split('\n')
    .filter(
      (file) =>
        file !== `specs/${spec}/tasks.md` &&
        !planned.some(
          (one) => one === file || (one.endsWith('/') && file.startsWith(one)),
        ),
    );
  if (outside.length > 0) {
    console.log(`${id} touched files outside its plan: ${outside.join(', ')}`);
  }
}

const start = git('rev-parse', feature);
let joined = start;
for (const id of ids) {
  const merge = spawnSync(
    'git',
    [
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      joined,
      branchOf(id),
    ],
    { encoding: 'utf8' },
  );
  const [tree, ...files] = merge.stdout.trim().split('\n');
  if (merge.status !== 0) {
    console.log(`CONFLICT in ${id}: ${files.join(', ') || merge.stderr}`);
    process.exit(1);
  }
  const parents = ['-p', joined, '-p', branchOf(id)];
  joined = git('commit-tree', tree, ...parents, '-m', `join ${id}`);
}

const place = mkdtempSync(join(tmpdir(), 'join-'));
git('worktree', 'add', '--quiet', '--detach', place, joined);
const npm = (...args) =>
  spawnSync('npm', args, { cwd: place, encoding: 'utf8' });

let failed = npm('ci', '--no-audit', '--no-fund').status !== 0;
if (failed) console.log('FAILED npm ci');
for (const check of failed ? [] : CHECKS) {
  const { status, stdout, stderr } = npm('run', check);
  console.log(`${status === 0 ? 'passed' : 'FAILED'} ${check}`);
  if (status === 0) continue;
  failed = true;
  console.log((stdout + stderr).trim().split('\n').slice(-30).join('\n'));
}
console.log(`Folder: ${place}`);
console.log(`Range: ${start}..${joined}`);
console.log(`Remove it with: git worktree remove --force ${place}`);
process.exitCode = failed ? 1 : 0;
