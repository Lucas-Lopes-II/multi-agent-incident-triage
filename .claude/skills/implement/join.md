# Join the tasks that were built at the same time

Each pull request passed its own checks, but nobody has seen them together yet. Nothing here is pushed, and
only the maintainer merges.

## Before the first merge

1. Every pull request of the round is "Ready to merge", and its CI passed. Run `git fetch origin`.
2. Run `node .claude/skills/implement/join.js specs/<spec folder> <task ids in the order of tasks.md>`. It
   joins the branches in a throwaway folder and runs the four checks there.
3. Start the **integrator** agent with the folder and the range that the script prints, and the pull request
   numbers. It looks for what a check can't see.
4. Tell the maintainer, in their language: the result of the checks, the integrator's findings, the files
   that a task touched outside its plan, and the steps to merge:
   1. Merge the first pull request on GitHub.
   2. For each next one, in order: run `gh pr update-branch <number>` in a terminal, wait for CI, and merge.
      It brings the feature's branch into the pull request, so an agent never runs it.
5. Remove the folder with the command that the script prints.

A problem goes back to the window of the task that caused it, and this starts again.

## A conflict

The script names the task and the files. The maintainer merges the tasks before it. Then, in the folder of
the task with the conflict, they run `git fetch origin` and `git merge origin/<feature branch>` in a
terminal, because agents don't merge, and type `/implement <spec id> <task id>` there. Now:

1. Start the **integrator** agent to resolve the conflict. It commits and pushes.
2. Run `node .claude/skills/implement/check-merge.js <merge commit>` yourself. It lists what one side had and
   the result lost. Each line needs a reason from the integrator, or it goes back.
3. Start a **new reviewer** for the pull request, as in step 5 of the skill: the code has changed since its
   review.
