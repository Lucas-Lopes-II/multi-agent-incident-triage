---
name: implement
description: Runs the agent workflow for an approved spec. Picks the next tasks, has the developer agent build them and open a pull request, and loops with the reviewer agent until the verdict is "Ready to merge". Then it tells the maintainer, who merges. Use when the maintainer types /implement <spec id>.
argument-hint: <spec id, such as 001>
disable-model-invocation: true
---

# Implement the next tasks of spec $ARGUMENTS

You orchestrate. The agents in `.claude/agents/` do the work. Keep your own context small: pass
paths, task ids and pull request numbers, not file contents. The rules are in CLAUDE.md, under
"Git" and "Agent workflow".

## 1. Check, and stop to tell the maintainer if anything fails

- `gh auth status` succeeds.
- The spec, plan and tasks in `specs/$ARGUMENTS-*/` all say `status: approved`.
- No pull request of this workflow is still waiting for the maintainer (`gh pr list --author
"@me"`). One at a time keeps every branch on top of `main`.
- `git status` shows no changes, apart from files that belong to the next tasks.

## 2. Pick the tasks

Take the next unticked tasks in `tasks.md`, in order. Stop before a task marked
**(maintainer)**, a task that costs money, or a task the plan doesn't make clear. Group tasks
into one pull request while the estimate stays within 500 lines (CLAUDE.md). One task may be a
pull request of its own.

## 3. Build

Run `git fetch origin` and `git switch -c <branch> origin/main`, with a branch named after the
spec folder and the tasks, such as `feature/001-log-explainer-download`. Start the
**developer** agent with the spec folder, the task ids and the branch. It reports the pull
request number.

## 4. Review, at most three rounds

1. Start the **reviewer** agent with only the pull request number and the spec folder. Never
   pass it the developer's report.
2. "Ready to merge": go to step 5.
3. "Changes needed": send the findings to the same developer agent with SendMessage, wait for
   its push, then ask the same reviewer to check again.

After the third round without "Ready to merge", go to step 5 with the open findings.

## 5. Tell the maintainer

Send a push notification if that tool is available. End with a short message in the
maintainer's language: the pull request link, its tasks, the review rounds, the CI result, and
what is left for the maintainer, which is the merge or the open findings. Never merge.
