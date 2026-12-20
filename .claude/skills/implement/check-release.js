import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import process from 'node:process';

// What code can check before a release, so that the auditors, which are expensive, look only for
// what it can't. It says nothing about whether the product is good.

const folder = process.argv[2];
if (!folder || !existsSync(join(folder, 'tasks.md'))) {
  console.error('Usage: node check-release.js specs/NNN-short-name');
  process.exit(1);
}

const read = (path) => readFileSync(path, 'utf8');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const matches = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1]);
const filesIn = (path) => git('ls-files', path).split('\n').filter(Boolean);
const problems = [];

// 1. Only the task that raises the version is still open.
const open = matches(
  read(join(folder, 'tasks.md')),
  /^- \[ \] \*\*(.+?)\*\*/gm,
);
if (open.length > 1)
  problems.push(`Still open: ${open.slice(0, -1).join(', ')}`);

// 2. The scores come from the code that is being released.
/** A file and everything that it imports from this repository. */
function withImports(path, seen = new Set()) {
  if (seen.has(path) || !existsSync(path)) return seen;
  seen.add(path);
  for (const next of matches(read(path), /\bfrom '(\.[^']+)'/g)) {
    withImports(normalize(join(dirname(path), next)), seen);
  }
  return seen;
}
for (const name of existsSync('evals') ? readdirSync('evals') : []) {
  const results = `evals/${name}/results`;
  const measuredAt = git('log', '-1', '--format=%H', '--', results);
  if (measuredAt === '') {
    problems.push(`evals/${name} has no results`);
    continue;
  }
  const used = [...withImports(`evals/${name}/run.ts`)].filter(
    (path) => !path.startsWith('evals/'),
  );
  const changed = git(
    ...['diff', '--name-only', measuredAt, 'HEAD', '--', 'prompts', ...used],
  );
  if (changed !== '') {
    problems.push(
      `The scores of evals/${name} are older than ${changed.split('\n').join(', ')}`,
    );
  }
}

// 3. What the documents tell people to run, open or set is real.
const { scripts, version } = JSON.parse(read('package.json'));
const documents = filesIn('*.md').filter((path) =>
  /^(?:docs\/)?[^/]+$/.test(path),
);
for (const path of documents) {
  // A report that is shown as an example can name the commands of another project.
  const text = read(path).replace(/^```json\n.*?^```$/gms, '');
  for (const script of matches(text, /\bnpm run ([\w:-]+)/g)) {
    if (!(script in scripts)) problems.push(`${path}: no script ${script}`);
  }
  for (const link of [
    ...matches(text, /\]\((?!https?:|mailto:|#)([^)#\s]+)/g),
    ...matches(
      text,
      /\bnode (?:--\S+ )*((?:src|evals|\.claude)\/\S+?\.[jt]s)\b/g,
    ),
  ]) {
    if (!existsSync(join(dirname(path), link)) && !existsSync(link)) {
      problems.push(`${path}: no file ${link}`);
    }
  }
}
const code = filesIn('src')
  .filter((path) => !path.endsWith('.test.ts'))
  .map(read)
  .join('\n');
const documented = matches(read('.env.example'), /^#? ?([A-Z][A-Z\d_]+)=/gm);
const inCode = matches(code, /\benv\.([A-Z][A-Z\d_]+)/g);
for (const name of new Set(inCode)) {
  if (!documented.includes(name)) problems.push(`.env.example misses ${name}`);
}
for (const name of documented) {
  if (!code.includes(name)) problems.push(`No code reads ${name}`);
}

// 4. The release has notes, and both version numbers agree.
if (JSON.parse(read('package-lock.json')).version !== version) {
  problems.push('package.json and the lockfile have different versions');
}
const changelog = existsSync('CHANGELOG.md') ? read('CHANGELOG.md') : '';
const unreleased = changelog
  .split(/^## /m)
  .find((part) => /^\[?Unreleased/.test(part));
if (!/^- /m.test(unreleased ?? '')) {
  problems.push('CHANGELOG.md has nothing under Unreleased');
}

console.log(problems.join('\n') || 'OK: now the auditors can start');
process.exitCode = problems.length > 0 ? 1 : 0;
