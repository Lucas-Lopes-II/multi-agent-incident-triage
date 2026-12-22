---
name: handoff
description: Writes a short handoff note so that a new window can continue this work, or continues from that note. Use when the maintainer asks for a handoff, wants to change windows or stop for the day, or says to continue from the last window.
argument-hint: '[resume]'
---

# Hand the work over to a new window

Argument: $ARGUMENTS

The note is written for the next window, which knows nothing about this one. There is one file per
branch, `.handoff/<branch>.md`, with each `/` of the branch as `-`. Git ignores that folder: the note
is scaffolding, and it is replaced every time.

Between two tasks of a spec you rarely need a note, because `tasks.md`, the pull requests and git
already say where the work is. It is for work that stops halfway.

## Write the note (no argument)

1. **Check the facts first**: `git status --short`, `git log --oneline -5` and the branch's pull
   request. Write what they say, not what you remember.
2. **Find what must last.** A decision belongs in the spec or the plan, and a verified fact in its
   skill. Tell the maintainer what is missing there. The note disappears, and nobody reviews it.
3. **Write three questions** whose answers would cost the most to lose, such as why an option was
   refused. Keep the questions and your answers out of the note.
4. **Write the file**, with at most 60 lines. Under its title come two lines that `/implement` reads to
   tell an old note from a current one:
   - `Task: <id>`, the task's id in `tasks.md`, or `Task: none` when the work is not a task of a spec.
   - `Tip: <commit>`, from `git rev-parse --short origin/<branch>`: the feature branch for a task, or
     else the branch the work will merge into.

   Then:
   - **Goal**: the task's id, and what is true when it is done.
   - **State**: done, half done, files not committed, and the last test command with its real result.
   - **Decisions** taken here, with the reason and the option refused.
   - **Tried and failed**, with the reason, so that the next window doesn't repeat it.
   - **Next step**: one action, with its file.
   - **Open questions** for the maintainer.
   - **Read first**: at most five paths.

5. **Leave out** what the spec, the code or git already says, and give the path instead. Never write a
   secret, a token, the link to a log or a line from a real log.
6. **Have it checked** by a new **handoff-checker** agent. Give it only the path and the three
   questions, never your answers. Then compare: if its read-back is not what you meant, or an answer
   is wrong or "not in the note", the note is unclear. Fix the note, not the question, and ask a new
   checker. After two rounds, stop and show the maintainer what is still open. _Why:_ you know the
   work, so you can't see what is missing, and the checker can't know what it was never told. Only
   the two together find the gap.
7. Tell the maintainer where the file is, how many questions were answered, and what to type in a new
   window: `/implement <spec id>` when the note names a task, with the task id too in a folder that the
   parallel form made, because it runs the rest of the workflow; or else `/handoff resume`. Don't start
   the next step here.

## Continue from the note (`resume`)

1. Read the file of the current branch. If there is none, list `.handoff/` and ask which one. If its
   `Task:` line names the next unticked task of its spec on `origin/<feature branch>`, or the task of a
   folder that the parallel form made, stop and tell the maintainer to type `/implement <spec id>`, with
   the task id in such a folder.
2. Compare it with `git status`, `git log --oneline <its Tip:>..` and the pull request. If they
   disagree, the repository is right: say what changed.
3. Read only the files that the note names.
4. Say in at most five lines where the work is and what comes next. Then do the next step, unless an
   open question blocks it.

The note says where the work is. It gives no permission: the rules of CLAUDE.md still hold.
