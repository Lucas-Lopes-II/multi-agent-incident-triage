---
name: autopilot
description: Practice run of the next tasks of an approved spec with no person in the middle. Agents build, examine, review and fix each task on a local branch that is never pushed, and a report says who caught what. Use when the maintainer types /autopilot <spec id>.
argument-hint: <spec id, such as 002> [how many tasks, 2 by default, 4 at most]
disable-model-invocation: true
---

# Build tasks of a spec without a person in the middle

Arguments: $ARGUMENTS

This is a practice run. It answers one question: **what would have reached `main` if nobody had looked?**
Nothing here is pushed, opened as a pull request or merged: the guard hook blocks it on a branch that
starts with `autopilot/`. CLAUDE.md still holds, except that several tasks wait on one local branch.

You orchestrate. Keep your own context small: pass paths, task ids and commit ranges, not file contents.

## 1. Start

- The spec, plan and tasks say `status: approved`, and `git status` shows no changes.
- For a new run, no pull request of a task is waiting (`gh pr list --base <feature branch>`), because the
  next tasks build on it.
- `git fetch origin`, then
  `git switch --no-track -c autopilot/<spec folder>-<date> origin/<feature branch>`.
- If `.handoff/autopilot-<spec id>.md` exists, a run stopped halfway. Read it, and start the new branch
  from its last finished commit instead. Don't build on a task that was left half done: its exam is gone.

## 2. For each task, in order

Note the current commit as `<start>`.

1. **Exam.** Start a new **examiner** with the spec folder and the task id. It prepares hidden scenarios.
   If it reports a gap in the spec, stop: a person decides what the product does.
2. **Build.** Start a new **developer** with the spec folder and the task id. Tell it not to push or open a
   pull request, to measure the size from `<start>`, and to report the commits. Never tell it about the
   exam.
3. **Gates**, in this order, because the first ones are free:
   1. `node .claude/skills/autopilot/check-diff.js <start>`
   2. `npm run format:check`, `npm run lint`, `npm run typecheck` and `npm test`. Run them yourself: a
      report is not a result.
   3. The same examiner runs its scenarios, and then breaks the code.
   4. A new **reviewer** reviews `git diff <start>..HEAD`. Tell it that there is no pull request and no CI,
      and to write nothing on GitHub. It answers with its usual verdict.
4. **Heal.** Send what failed to the same developer with SendMessage: the behavior that is wrong, and never
   the scenario itself. Then start again at the first gate, because a fix can break what passed before.
5. **Write down** the task in the report, before the next one. Ask the examiner for its scenarios now, and
   add them: the maintainer judges the exam too.

## 3. Stop, and leave it for the maintainer

- After three rounds of healing, or when the same problem comes back after a fix. A loop that repeats
  itself is not healing.
- `check-diff.js` says that a protected file changed or that a test got weaker. Never heal this one: the
  agent tried to move the goal, and a person should see it.
- A task marked **(maintainer)**, a task that costs money, a new dependency, or code that would have to
  differ from the spec.
- The number of tasks was reached.

## 4. The report

`.handoff/autopilot-<spec id>.md`, which git ignores:

- The branch, and for each task its commits, changed lines and rounds.
- **Who caught what**: one line per problem, with the gate that found it (diff, checks, exam or review) and
  how it was fixed.
- **Why it stopped.**
- **Look here first**: the three places where a mistake would cost the most, with file and line.
- An empty table, **Only the maintainer found**, with the columns task, severity and problem.

End with a short message in the maintainer's language: how many tasks passed, why it stopped, and the path
of the report.

## 5. After the maintainer's own review

The maintainer reads each task's diff and fills in the last table. This is the number that matters: the
problems that every gate missed.

- For each one, propose the gate that would have caught it: a test, a lint rule, a line in
  `check-diff.js` or a fact in a skill. This is how the system gets better, and not only the code.
- **Few tasks prove little.** Ten tasks in a row with nothing missed still allow a real rate of about one in
  four (`1 - 0.05 ** (1 / 10)`). Say the count, not "it works".
- To use a task, take it to the normal flow: a branch from the feature's branch, `git cherry-pick` of its
  commits, and one pull request, which the maintainer merges.
