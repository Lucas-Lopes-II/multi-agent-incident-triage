import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';

// Says which tasks of a spec can be built at the same time. The task-planner agent writes what each
// task needs and which files it will touch. That is a judgment, so it can be wrong. What follows
// from it is not: this script decides, and gives the same answer every time.

const MAX_AT_ONCE = 3;

const [folder = '', onlyTask] = process.argv.slice(2);
const spec = basename(folder);
if (!/^\d{3}-/.test(spec)) {
  console.error('Usage: node check-plan.js specs/NNN-short-name [task id]');
  process.exit(1);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const feature = `origin/feature/${spec}`;
// A task's own folder has no copy of .handoff/, so the plan is always read from the main one.
const mainFolder = dirname(
  git('rev-parse', '--path-format=absolute', '--git-common-dir'),
);
const plan = JSON.parse(
  readFileSync(
    join(mainFolder, '.handoff', `parallel-${spec.slice(0, 3)}.json`),
    'utf8',
  ),
);

// A task runs from its checkbox to the next checkbox or heading.
const tasks = git('show', `${feature}:specs/${spec}/tasks.md`)
  .split(/^(?=- \[[ x]\] |## )/m)
  .flatMap((block) => {
    const id = /^- \[[ x]\] \*\*(T\d+[a-z]?)\b/.exec(block)?.[1];
    if (id === undefined) return [];
    return {
      id,
      done: block.startsWith('- [x]'),
      forMaintainer: /\(maintainer|costs money\)/.test(block),
      needs: plan.tasks[id]?.needs ?? [],
      // Every task ticks its own line there, and git joins that.
      files: (plan.tasks[id]?.files ?? []).filter(
        (file) => file !== `specs/${spec}/tasks.md`,
      ),
    };
  });
const ids = new Set(tasks.map((task) => task.id));
const done = new Set(tasks.filter((task) => task.done).map((task) => task.id));

const covers = (one, other) =>
  one === other || (one.endsWith('/') && other.startsWith(one));
const inCommon = (one, other) =>
  one.files.find((a) => other.files.some((b) => covers(a, b) || covers(b, a)));

/** Why a task can't start next to the ones that are running, or undefined if it can. */
function reasonToWait(task, finished, running) {
  const missing = task.needs.filter((id) => !finished.has(id));
  if (missing.length > 0) return `needs ${missing.join(', ')}`;
  if (task.forMaintainer && running.length > 0) return 'is for the maintainer';
  for (const other of running) {
    if (other.forMaintainer) return `waits for the maintainer in ${other.id}`;
    const file = inCommon(task, other);
    if (file !== undefined) return `shares ${file} with ${other.id}`;
  }
  return running.length >= MAX_AT_ONCE
    ? `waits: ${MAX_AT_ONCE} at once is the limit`
    : undefined;
}

/** Adds the tasks that can start now, in the order of the list. */
function fill(finished, running) {
  const all = [...running];
  for (const task of tasks) {
    if (finished.has(task.id) || all.includes(task)) continue;
    if (reasonToWait(task, finished, all) === undefined) all.push(task);
  }
  return all;
}

const problems = tasks
  .filter((task) => !task.done)
  .flatMap((task) => [
    ...(plan.tasks[task.id] ? [] : [`${task.id} is not in the plan`]),
    ...(plan.tasks[task.id] && task.files.length === 0
      ? [`${task.id} names no file`]
      : []),
    ...task.needs
      .filter((id) => !ids.has(id))
      .map((id) => `${task.id} needs ${id}, which is not a task`),
    ...task.files
      .filter((file) => /^[./~]*\/|\.\.|[*?{]/.test(file))
      .map((file) => `${task.id} names ${file}, which is not a path`),
  ]);

// Play the plan to its end. If it gets stuck, two tasks wait for each other.
const played = new Set(done);
let rounds = 0;
while (problems.length === 0 && played.size < tasks.length) {
  const next = fill(played, []);
  if (next.length === 0) {
    const stuck = [...ids].filter((id) => !played.has(id));
    problems.push(`These tasks wait for each other: ${stuck.join(', ')}`);
  }
  for (const task of next) played.add(task.id);
  rounds += 1;
}

const head = git('rev-parse', feature);
if (onlyTask === undefined && plan.checkedAt !== head) {
  problems.push(
    `The plan was checked at ${plan.checkedAt}, and the branch moved. Check it again for ${plan.checkedAt}..${head}`,
  );
}
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}

// A task is running while it has a branch, such as feature/002-secure-mcp-tools-t07, and no tick.
const branches = git('for-each-ref', '--format=%(refname)').split('\n');
const running = tasks.filter(
  (task) =>
    !task.done &&
    branches.some((name) =>
      name.endsWith(`/feature/${spec}-${task.id.toLowerCase()}`),
    ),
);

if (onlyTask !== undefined) {
  const task = tasks.find(({ id }) => id === onlyTask);
  const reason =
    task === undefined || task.done
      ? 'is not an open task'
      : reasonToWait(
          task,
          done,
          running.filter((other) => other !== task),
        );
  console.log(`${onlyTask} ${reason ?? 'can run now'}`);
  process.exit(reason === undefined ? 0 : 1);
}

const all = fill(done, running);
const names = (list) => list.map((task) => task.id).join(', ') || 'none';
console.log(`Running: ${names(running)}`);
console.log(
  `Start now: ${names(all.filter((task) => !running.includes(task)))}`,
);
console.log(
  `Merge in this order: ${names(tasks.filter((task) => all.includes(task)))}`,
);
for (const task of tasks) {
  if (task.done || all.includes(task)) continue;
  console.log(`${task.id} ${reasonToWait(task, done, all)}`);
}
console.log(
  `${tasks.length - done.size} tasks are open. This plan needs ${rounds} rounds`,
);
