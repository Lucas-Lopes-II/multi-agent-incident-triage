import { execFileSync, spawnSync } from 'node:child_process';
import console from 'node:console';
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';

// Breaks the code on purpose, one protection at a time, and checks that a test notices. An agent
// chooses what to break. This script does it, because "I removed it and the test failed" is a
// report, and a report can be wrong.

const list = process.argv[2];
if (!list) {
  console.error('Usage: node break-code.js <list.json>');
  process.exit(1);
}

/** Whether the tests pass. `--bail` stops at the first failure, which is all we need. */
const testsPass = () =>
  spawnSync('npm', ['test', '--', '--bail=1'], { stdio: 'ignore' }).status ===
  0;
const changes = () =>
  execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' });

const breaks = JSON.parse(readFileSync(list, 'utf8'));
// The code must be safe in git before this script touches it.
if (changes() !== '') {
  console.error('Commit your changes first: this script edits files');
  process.exit(1);
}
if (!testsPass()) {
  console.error(
    'The tests fail before any break, so a failure would prove nothing',
  );
  process.exit(1);
}

let missed = 0;
for (const { file, find, replace, why } of breaks) {
  const original = readFileSync(file, 'utf8');
  const parts = original.split(find);
  if (parts.length !== 2 || find === replace) {
    console.log(
      `BAD BREAK ${file} · ${why}: the text must appear exactly once`,
    );
    missed += 1;
    continue;
  }
  let noticed;
  try {
    writeFileSync(file, parts.join(replace));
    noticed = !testsPass();
  } finally {
    writeFileSync(file, original);
  }
  if (!noticed) missed += 1;
  console.log(`${noticed ? 'noticed' : 'NOT NOTICED'} ${file} · ${why}`);
}

if (changes() !== '') {
  console.error('A file is different from before. Look at git diff');
  process.exit(1);
}
console.log(`BREAKS: ${breaks.length - missed} of ${breaks.length}`);
process.exitCode = missed > 0 || breaks.length === 0 ? 1 : 0;
