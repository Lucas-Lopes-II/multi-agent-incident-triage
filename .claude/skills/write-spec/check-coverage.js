import console from 'node:console';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

// Checks a task list against its spec: every requirement appears in a task, no task names a
// requirement that doesn't exist, and every commit subject fits in 72 characters. A step that is
// only for the maintainer is not a task: it builds nothing.

const folder = process.argv[2] ?? '';
const [specFile, tasksFile] = ['spec.md', 'tasks.md'].map((name) =>
  join(folder, name),
);
if (!folder || !existsSync(specFile) || !existsSync(tasksFile)) {
  console.error(
    'Usage: node check-coverage.js specs/NNN-short-name\n' +
      'The folder must have a spec.md and a tasks.md.',
  );
  process.exit(1);
}

const spec = readFileSync(specFile, 'utf8');
// A task runs from its checkbox to the next checkbox or heading.
const tasks = readFileSync(tasksFile, 'utf8')
  .split(/^(?=- \[[ x]\] |## )/m)
  .filter((block) => /^- \[[ x]\] \*\*T\d+/.test(block));

const required = new Set(
  [...spec.matchAll(/^- ((?:FR|GR|NFR)-\d{3}) —/gm)].map((match) => match[1]),
);
const referenced = new Set(
  tasks.join('').match(/\b(?:FR|GR|NFR)-\d{3}\b/g) ?? [],
);
const subjects = tasks.flatMap((task) =>
  [...task.matchAll(/`([a-z]+\(\d{3}\): [^`]+)`/g)].map((match) => match[1]),
);

const problems = [
  ...[...required]
    .filter((id) => !referenced.has(id))
    .map((id) => `${id} has no task`),
  ...[...referenced]
    .filter((id) => !required.has(id))
    .map((id) => `${id} is not in the spec`),
  ...subjects
    .filter((subject) => subject.length > 72)
    .map((subject) => `Over 72 characters: ${subject}`),
];

console.log(
  problems.join('\n') ||
    `OK: ${required.size} requirements, ${tasks.length} tasks`,
);
process.exitCode = problems.length > 0 ? 1 : 0;
