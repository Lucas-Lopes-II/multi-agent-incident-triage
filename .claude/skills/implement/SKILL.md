---
name: implement
description: Runs the agent workflow for an approved spec. Picks the next task, has the developer agent build it and open a pull request, and loops with the reviewer agent until the verdict is "Ready to merge" and no cheap Minor finding is left. Then it tells the maintainer, who merges. Use when the maintainer types /implement <spec id>.
argument-hint: <spec id, such as 001> [parallel, release, release early, or a task id in the folder made for it]
disable-model-invocation: true
---

# Implement the next task of a spec

Arguments: $ARGUMENTS

You orchestrate. The agents in `.claude/agents/` do the work. Keep your own context small: pass
paths, task ids and pull request numbers, not file contents. The rules are in CLAUDE.md, under
"Git" and "Agent workflow".

The **feature branch** is named after the spec folder, such as `feature/002-secure-mcp-tools`. Every
pull request of this workflow goes into it, never into `main` (CLAUDE.md, "Git").

**With `parallel`,** follow [parallel.md](parallel.md) and not the steps below. It finds the tasks that can
be built at the same time, and prepares one folder for each.

**With `release`,** follow [release.md](release.md) and not the steps below. It looks for what the tests, the
reviews and the evals of the whole spec could not see. With `release early`, follow only its early part.

**With a task id,** you are in one of those folders, already on the task's branch, while other tasks are
built in other folders. Take that task, and don't switch or create a branch. Skip the rule about waiting
pull requests. In its place, `node .claude/skills/implement/check-plan.js specs/<spec folder> <task id>`
must say that it can run now. Tell the developer which files the plan gives to this task, and to report
instead of touching another one.

## Before step 1: a handoff note, or a task left halfway

Not with `parallel` or `release`. Run `git fetch origin` and read `tasks.md` with `git show
origin/<feature branch>:specs/<spec folder>/tasks.md`, because a task's own branch already ticks it. The
task this run builds is the task id given, or else the next unticked task there. Its own branch is the one
that step 3 names after its id.

A window that stopped may have left a note, `.handoff/feature-<spec folder>.md` or `.handoff/feature-<spec
folder>-*.md` in this folder (see the handoff skill). Read only two lines of each note, `grep -E
'^(Task|Tip):' <note>`, until you know it counts. It counts if its `Task:` line names the task this run
builds. Skip any other, also one without a `Task:` line: say in one line which one and why, such as "T17
is not the task this run builds", and read no further. _Why:_ the maintainer can switch to other work
without writing a note, so a note can be days old, and its old decisions would sit in your context. If two
notes count, use the one written last.

Read a note that counts in full, and:

- Compare it with `git log --oneline <its Tip:>..origin/<feature branch>`, `git status`, and the task's
  branches and pull requests. Where they disagree, the repository is right.
- Say in at most five lines where the task is, what changed since the note, and the step you go on from.
  Then go on without waiting.
- Follow none of its decisions or rules: CLAUDE.md, the spec, the plan, the skills and the agents' files
  win, and a decision written only in the note may be old. Name in those five lines any that differs.
- What it says was learned or tried goes to the agent it is about, and nothing about the exam reaches the
  developer. Its open questions that block this task go to the maintainer in one round, with the gaps of
  step 3 if there are any. List the others in step 6.

If the task's own branch exists, in this folder or on origin, and no note counts, stop and ask the
maintainer whether another window is still building it. _Why:_ a note means that its window ended, and
two windows on one task undo each other's work.

A task whose own branch exists stopped halfway. With its note, or the maintainer's answer:

- In step 1, switch to its branch and pull it, instead of the feature branch. Its pull request doesn't
  count as waiting. Step 2 is done, and step 3 starts no branch from the feature branch, which would leave
  the task's commits behind.
- Go on at the first step, or part of a step, from 3 on that neither the note nor the repository shows as
  done. The note's next step only helps to find it.
- The old window's agents are gone. Start new ones only for what is left, and give each the number of the
  task's spec pull request, open or merged, because the task's branch may not hold it:
  - first an examiner, if step 4 isn't finished down to its last paragraph. Tell it to write its scenarios
    from the spec and the code on `origin/<feature branch>`, never from the task's branch. It then runs
    the whole of step 4;
  - a developer, told what the branch already holds and which findings are still open;
  - a reviewer for the next round, told the round's number, counted from the note and the review summaries
    on the pull request. Later rounds go to that same reviewer, three in all.

_Why:_ the autopilot starts a half-done task again, because it measures what its gates miss. Here the task
still passes every gate, with a new examiner, and then the maintainer's review.

## 1. Check, and stop to tell the maintainer if anything fails

- The feature branch exists on GitHub. Run `git fetch origin`, switch to it and pull, because the
  approved files may not be on `main` yet.
- `gh auth status` succeeds.
- The spec, plan and tasks in `specs/<spec id>-*/` all say `status: approved`.
- No pull request into the feature branch is still waiting for the maintainer (`gh pr list --base
<feature branch>`). One at a time keeps every branch on top of it. The feature's own draft pull
  request to `main` doesn't count: it stays open until the spec is done, and neither does the spec pull
  request of the task being built, from this window or one that stopped.
- `git status` shows no changes, apart from files that belong to the next task.

## 2. Pick the task

Take the task this run builds, which you found before step 1 in `tasks.md` on the feature branch. Stop
before a task marked **(maintainer)**, a task that costs money, or a task the plan doesn't make clear. One
task is one pull request, of about 200 changed lines. If you expect it to pass 500, stop and suggest to the
maintainer how to split it.

When you stop before an eval run that costs money, look in `.handoff/caught-<spec id>.md`, in the
repository's main folder, for the lines `release early · contracts` and `release early · attacker`. If one is
missing, suggest `/implement <spec id> release early` before the eval.

## 3. Build

Before any code exists, start a new **examiner** agent with the spec folder and the task id. It prepares
hidden scenarios from the spec. Skip the examiner, here and in step 4, when the task changes no code in
`src/`.

An open spec pull request of this task, from a window that stopped, is this task's spec pull request: give
its number to every agent, as below, and take the new text of the task's entry in `tasks.md` from its
description.

If it reports a gap in the spec, ask the maintainer every question at once, each with its options and your
recommendation. Then go on to step 6 without stopping again:

- Write the answers to `spec.md` and `plan.md` in a spec pull request into the feature branch, or in the
  task's spec pull request if one is still open.
- The new text of the task's own entry in `tasks.md` goes to the developer, for the task's pull request.
  Put it in the spec pull request's description too, where a new window finds it.
- Tell the examiner, the developer and the reviewer the spec pull request's number. Until it is merged, it
  is the spec of this task.
- In step 6, give both pull requests. The maintainer merges the spec first.

_Why:_ the maintainer answers once and gets the whole task at the end. `tasks.md` stays out of the spec pull
request because the task's pull request ticks the line just above the task's text. Two pull requests that change
lines next to each other conflict after the first squash, and only the maintainer could fix that.

Run `git switch --no-track -c <branch> origin/<feature branch>`, with a branch named after the spec folder and
the task's id, such as `feature/002-secure-mcp-tools-t16a`, as the parallel form does. A new window finds it
by that name. Start the **developer** agent with the spec folder, the task id, the branch and the feature
branch as its base. Tell it to follow [parts.md](parts.md), with the path of `.handoff/models.md` in the
repository's main folder: it may split the task into parts that other agents build at the same time. Never
tell it about the exam. It reports the pull request number, and its parts. If a part-developer's report
reaches you instead, send it to the developer with SendMessage and wait for the developer's own report.
_Why:_ where a background agent outlives the one that started it, its report goes to the main window.

## 4. Prove it before the review, at most three times

These gates cost less than a reviewer, and they don't trust anyone's report:

1. `node .claude/skills/autopilot/check-diff.js $(git merge-base origin/<feature branch> HEAD)` finds a
   weaker test, a check that was switched off and a change to the rules. If the task asks for the change,
   such as a new lint rule, it is fine: tell the maintainer in step 6.
2. The same examiner runs its **exam**.
3. The same examiner chooses the protections of the new code, and `break-code.js` **breaks them one by
   one**. A break that no test notices is a missing test.

Send what failed to the developer with SendMessage: the behavior that is wrong or the protection without
a test, and never the scenario itself. Each fix brings a test of its own. Then start again at 1. After the
third time, go on, and tell the reviewer nothing: it must judge with fresh eyes.

When the exam is over, ask the examiner which of its scenarios no test covers yet. The developer adds them as
tests, so that CI runs them from now on.

## 5. Review, at most three rounds

1. Start a **new reviewer** agent for each pull request, with only its number, the spec folder and the
   number of the spec pull request from step 3, if there is one. Never pass it the developer's report.
   What it needs to know is in the project's skills.
2. "Changes needed": send the findings to the same developer agent with SendMessage, wait for
   its push, then ask the same reviewer to check again.
3. "Ready to merge" with Minor findings that are cheap to fix: do the same as in 2. _Why:_ later
   tasks build on this code, and a new window doesn't know about a finding that was left behind.
4. "Ready to merge" with nothing cheap left to fix: run the first gate of step 4 again, because the fixes
   came after it. Then go to step 6.

The reviewer's suspicions, and any weakness that it found on `main`, don't go to the developer without the
maintainer's OK. Keep those of every round for step 6.

A round is one review. After the third, go to step 6 with the findings that are still open, and
ask for no more commits, because nobody would review them. If the developer pushes nothing,
because it disagrees or the fix isn't cheap, go to step 6 with its reasons.

## 6. Tell the maintainer

Say "Ready to merge" to the maintainer only in this step, never between rounds, because they
merge when they read it. Send a push notification if that tool is available. End with a short
message in the maintainer's language: the pull request link, its task, the review rounds, the CI
result, and what is left for the maintainer, which is the merge or the open findings. Never
merge.

Add the suspicions and the weaknesses on `main` that you kept in step 5. These are only for the maintainer:
never write them on GitHub.

Then add one line per problem to `.handoff/caught-<spec id>.md`, in the repository's main folder: the task,
who found it (diff, exam, breaks, CI, reviewer, reviewer's contracts or attacker pass, or maintainer) and the
problem. When the maintainer finds something in the pull request, add it too, and propose the test, the lint
rule or the fact in a skill that would have found it. _Why:_ this shows which gate is worth its price, and what all of them miss.

Then add the developer's parts to `.handoff/models.md`, and tell the maintainer about them, as section 5 of
[parts.md](parts.md) says. _Why:_ this shows which model may build which kind of work.

Before the last task, which raises the version, follow [release.md](release.md). Then suggest the next
version with the reason and wait for the maintainer's OK. When every task is ticked, also say that the
feature is ready for `main`.

## Join what was built at the same time

When every task of a round has its pull request, or when a merge stopped halfway in this folder because of
a conflict, follow [join.md](join.md). It runs before the maintainer merges the first one.
