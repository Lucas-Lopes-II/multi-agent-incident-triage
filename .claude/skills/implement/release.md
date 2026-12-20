# Audit the spec before its release

The tests say that the code does what we thought of. This step looks for what nobody thought of. It is the most
expensive step of a spec, and it runs once, when only the task that raises the version is open.

## 1. The cheap part

1. Run `node .claude/skills/implement/check-release.js specs/<spec folder>` on the feature branch, and fix what it
   finds with a normal pull request. Old eval scores are the maintainer's choice, because a new run costs money:
   run it again, or write in the README which version was measured.
2. Make a throwaway folder, and run `npm ci` and the four checks there:
   `git worktree add --detach <temporary folder> origin/<feature branch>`.

## 2. The audit

1. Start four new **auditor** agents at the same time, one for each angle: `contracts`, `stranger`, `numbers` and
   `attacker`. Give each one only the folder, the spec folder and its angle. Never pass it what another one found.
2. Start the **integrator** with the same folder and the range `origin/main..origin/<feature branch>`. Here it looks
   for contradictions between all the tasks of the spec.
3. Run the proofs yourself: `npx vitest run tests/audit`. A proof that passes is not a finding. Read each one that
   fails: it must fail for the reason that the auditor gives, and not because of a mistake in the test.

## 3. The decision

Show the maintainer one table, in their language: the finding, its severity, its proof and what you suggest.
For each one they choose:

- **Fix now.** Always for a Blocker, and normally for a Major. It becomes a task in `tasks.md`, in a pull request
  that the maintainer approves, and then `/implement` builds it. The proof moves into the normal tests.
- **Later.** An issue, with the proof in it. Show the text first, and open it only with their OK.
- **Accept.** One sentence in the README's limits. A limit that is written down is honest. One that a reader finds is
  a bug.

After the fixes, run again only the angles that had a Blocker or a Major. Two audits are the limit: after that, the
maintainer decides with what there is.

## 4. Learn from it

Add each finding to `.handoff/caught-<spec id>.md` as `release`. Then propose the cheapest thing that would have
found it earlier: a test, a lint rule, a fake that behaves like the documentation, or a fact in a skill. _Why:_ the
next audit should find something new, and not the same thing again.

## 5. Close the spec

1. Every scenario has a passing test, and every score meets its minimum. No pull request into the feature branch is
   waiting.
2. Suggest the next version with the reason, and wait for the OK. Then build the last task: the version in
   `package.json` and the lockfile, the date in `CHANGELOG.md`, and `implemented` in the spec, the plan and the tasks.
3. The feature's pull request leaves draft. The maintainer reviews it and merges it with a merge commit.
4. After the merge, and with the maintainer's OK, tag the merge commit as `v<version>` and create the release with the
   lines of the changelog. Remove the throwaway folder.

## Is the audit any good?

Try it on a version whose problems you already know: `/implement 001 release v0.1.0`. With a version, the folder comes
from that tag, steps 1.1, 3 and 5 are skipped, and nothing is fixed. The maintainer compares the answers with the list
that they have. Don't look for that list, and don't ask for it before the auditors finish.
