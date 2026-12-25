# Build a task in parts

The developer of a task may split it into parts that other agents build at the same time, each one on the
model that its kind of work needs. A record of what the gates, the reviews and the maintainer found in each
part decides, over time, which model may build which kind. `/implement` gives the developer this file and the
path of the record, `.handoff/models.md` in the repository's main folder. Without a record, the list of
section 2 holds as it is.

## 1. Plan the parts (the developer)

Before any code, read the task and the code it touches, and list its parts. For each one: what it builds, the
files it creates or changes, tests included, the lines you expect, and its kind (section 2).

Split only when it pays:

- No file is in two parts, and no part needs the code of another to run its tests. Parts that do are one
  part. `tasks.md` and `CHANGELOG.md` are yours.
- Each part you hand over is about 60 lines or more. A new agent first reads the rules, the spec and the
  skills, so a smaller part costs more than it saves.
- At most three parts, yours included.

Count the lines as the size check in `developer.md` does. If the parts add up to more than 500, stop and
report before any code. _Why:_ T23 came to 758 lines, and a first guess of its size would have found that
before the build.

Pick each part's model as section 2 says. Most tasks are one part: you build it, unless its model is a
smaller one. In a task of two or three parts, build one yourself, the guard or else the hardest. A new
**part-developer** agent builds each other part, on the model you picked, Opus included.

## 2. Pick a model for each part

The kinds, from the strictest, with the models each one allows:

1. **guard**: code that decides what text from GitHub or a model may do, or where it goes: a check, a limit,
   a refusal, a redaction, or a record or request built from that text (see the `untrusted-data` skill).
   For example, the gate of the tool calls. Opus only.
2. **logic**: any other code, with its tests, such as an eval's grader. Opus only, until Sonnet earns it.
3. **tests**: tests, fakes and fixtures for code that already exists. Opus or Sonnet.
4. **docs**: prose, and data without logic, such as the README. Opus, Sonnet or Haiku.

A part of two kinds takes the stricter one. Give it the smallest model of its kind that its work suits, and
Opus when you are not sure. A line `off: <model> · <kind>` in the record takes that model off that kind.
Read only those lines, with `grep '^- off:'`: the others name scenarios of past exams.
_Why:_ #67 moved the developer from Sonnet to Opus, because its mistakes are the ones the review rounds spend
the most time on. So a smaller model starts on the work that is easiest to check, and earns the rest.

## 3. Build at the same time

Start every part-developer at once, in the background, always with the Agent tool's `model` set to the model
you picked. Give each one the spec folder, the task id, the number of the task's spec pull request and the
task's new text if there are any, its part, its files, the protections it must prove, and the files of the
other parts, which it must not touch. Then build your own part.

Until every part has reported, keep the part-developer's limits yourself: no git command that writes, no
command that writes every file, and checks of your own files only. Never end your turn while a part-developer
runs: wait for its notification. _Why:_ your report starts the exam and the breaks, which change files and run
every test in this folder.

When a part-developer stops because it needs another file, its checks fail or it left work undone, or it ends
without a report, answer it with SendMessage, or finish its part yourself. Never let two agents change one file. If the window stops
before the join, the parts stay uncommitted in the folder: the next developer checks them as unreviewed work.

## 4. Join (the developer)

When every part has reported, `git status` must show no file outside the parts' lists: if it does, stop and
report. Read each report: every protection it names must have a test that failed without it. Prove again
those of a part built on a smaller model, as in step 2 of "Build the task" in `developer.md`. Then run
`npm run format` and go on with steps 3 to 5 there for the whole task: the four checks, the tick, the
commit, the size and the pull request.

The parts, the agents and their models go only into your report. The commits, the pull request and the code
never name them, because CLAUDE.md forbids any mention of AI assistance there.

The failures of the gates and the findings of the review come to you. Fix those in a guard part yourself.
Send another to its part's developer with SendMessage, or fix it yourself when that is quicker. Wait for every
fix, check `git status`, then run the four checks, commit and push once for the round. Only you commit.

In your report, add one line per part: its number, kind, model and why, files, its lines in the final
`git diff --numstat`, and the tokens and minutes of its agent's notification, or `-` for your own part.

## 5. The record (the orchestrator, in step 6)

Add one line per part to `.handoff/models.md`, in the repository's main folder, with a quoted heredoc,
`cat >> <path> <<'EOF'`, so that the backticks of a finding don't run as commands. Append, because windows
that build at the same time write to it too. The developer's own part takes the tokens and minutes of the
developer's first notification, the one with the pull request: they include the plan and the join.

`- <date> · <spec id> <task> (#<pull request>) · part <n> · <kind> · <model> · <lines> lines · <tokens> tokens · <minutes> min · counts: <findings, or none> · other: <findings, or none>`

A finding belongs to the part whose files it names, or else to the part whose files its fix changed. A finding
about `tasks.md`, `CHANGELOG.md`, a commit or the pull request belongs to the developer's part. These count: a
Blocker or an Important finding of the reviewer, a scenario of the exam that failed, and a finding of the
maintainer. Write the rest under `other`, such as a protection that no test noticed, a Minor finding, or a part
that the developer took over: the breaks find a protection without a test in most tasks, on Opus too.

A part **failed** when something counts in it. A model other than Opus goes off a kind when at least 2 of its
last 3 parts of that kind failed, and at most 1 of Opus's last 3 parts of that kind, counting the parts there
are. Then add `- off: <model> · <kind> · <today's date> · <the tasks of those parts>`. Check again when a
finding of the maintainer comes in.

In the message of step 6, give each part in one line, and name a model that went off a kind. Then propose the
change to the list of section 2: the model off that kind, or, when that model's last 5 parts of one kind have
nothing that counts, the model on the next stricter kind, never on guard. Open that `docs:` pull request only
after the maintainer's yes, into the branch they name, and delete the `off` line if they say no. _Why:_ the
record changes which model builds what at once, and the skill changes only through a reviewed pull request.
