import console from 'node:console';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

// Checks a task list against its spec: every requirement appears in a task, no task names a
// requirement that doesn't exist, and every commit subject fits in 72 characters.

const folder = process.argv[2];
if (!folder) {
  console.error('Usage: node check-coverage.js specs/NNN-short-name');
  process.exit(1);
}

const spec = readFileSync(join(folder, 'spec.md'), 'utf8');
const tasks = readFileSync(join(folder, 'tasks.md'), 'utf8');

const required = new Set(
  [...spec.matchAll(/^- ((?:FR|GR|NFR)-\d{3}) —/gm)].map((match) => match[1]),
);
const referenced = new Set(tasks.match(/\b(?:FR|GR|NFR)-\d{3}\b/g) ?? []);
const subjects = [...tasks.matchAll(/`([a-z]+\(\d{3}\): [^`]+)`/g)].map(
  (match) => match[1],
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
    `OK: ${required.size} requirements, ${subjects.length} tasks`,
);
process.exitCode = problems.length > 0 ? 1 : 0;
