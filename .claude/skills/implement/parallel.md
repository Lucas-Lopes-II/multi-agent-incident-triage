# Build tasks at the same time

Two tasks in the same folder overwrite each other, because each one needs its own branch. So each task gets
its own folder (a git worktree), its own branch and its own window. Only the maintainer merges.

## 1. Plan

1. Do the checks of step 1 of the skill. A waiting pull request is fine here when its branch ends in a task
   id, such as `-t07`. If another one of a task is waiting, stop: the script can't see it.
2. Run `node .claude/skills/implement/check-plan.js specs/<spec folder>`.
   - There is no plan: start the **task-planner** agent with the spec folder.
   - The branch moved: start it with the range that the script shows. It checks only what changed.
   - Then run the script again. If it finds a problem twice, stop and show it.
3. Show the maintainer, in their language: what can start now, why the next ones wait, the order of the
   merges, what the planner was least sure about, and how many pull requests they will have to review.
   Then wait for their yes. If only one task can start, build it here, with the normal steps.

## 2. Prepare

For each task that the maintainer chose:

1. Make its folder next to this one, with the task id in lower case. Don't use `claude --worktree`, which
   starts from `main`:

   ```bash
   git worktree add --no-track -b <feature branch>-t07 ../<repository>-t07 origin/<feature branch>
   ```

2. Run `npm ci` in that folder. Never copy `.env` there: no task needs the key.

Then tell the maintainer to open each folder in its own window (`code <folder>`), accept the question about
trusting it, and type `/implement <spec id> <task id>`.

## 3. After each merge

The maintainer types `/implement <spec id> parallel` again. The plan is checked against the code that now
exists, so it gets better with each merge. Remove the folder of a merged task with
`git worktree remove <folder>`.
