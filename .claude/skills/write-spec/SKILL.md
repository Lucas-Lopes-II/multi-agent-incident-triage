---
name: write-spec
description: How to write a spec, plan or tasks file in this repository, with the checks that past reviews showed were missing. Use when the maintainer asks for a new spec, plan, task list or milestone, or asks to change or review one.
---

# Write a spec, a plan or a task list

The flow (branches, pull requests, approval) is in CLAUDE.md, under "How we work" and "Git". The
best examples are the files of `specs/001-log-explainer/` and `specs/002-secure-mcp-tools/`. This
file is the checklist to go through before opening the pull request. Each point comes from a real
review finding.

## All three

- Plain English and short sentences, for an international team.
- One file per pull request, with `status: draft`. Only the maintainer changes it.
- Before you start the next file, check on the feature branch that the last one says `approved`. A
  merged file can still say `draft`.
- Put the maintainer's decisions in the pull request description, each with a recommendation.

## The spec: what and why

- No libraries and no class names. Requirements use SHALL, with an id and the reason when it isn't
  obvious.
- **Check how the outside world behaves before you write a requirement about it.** Spec 002 asked
  for runs that "timed out", and GitHub marks those as cancelled.
- A number needs a source: a measurement, a price or a limit of someone else's system.
- List every setting that the feature needs, also the ones a reused part needs.
- Say what the user sees when something is cut, left out or refused.
- An AI feature has an eval set, minimum scores, guardrails and budgets.

## The plan: how

- Measure as the product will run: with its token, its data sizes and its libraries. Write down what
  was checked and when.
- Check a library in its documentation and source, at the version we would install.
- Walk through the spec, one requirement at a time, and find its place in the plan. The ones that
  get lost are:
  - rules about _all_ text, such as redaction, which also covers names and not only logs;
  - time limits for every request, reading the answer included;
  - what happens after money was spent: a paid result must not be thrown away;
  - what a log record holds when the input was bad;
  - who owns the state, when tests or evals run many sessions in one process.
- "By construction" needs proof. If a test proves it, name the test instead.
- A new dependency is a decision for the maintainer.

## The tasks: small steps

- One task is one pull request of about 200 changed lines, tests included. Compare with similar code
  in the repository, and split a task that could pass 400.
- No task needs something that a later one builds. A file belongs to the first task that needs it.
- Everything that runs in the end has a task that builds it, also the real client behind a fake.
- The first useful thing works end to end as early as possible.
- The last task raises the version and closes the spec.
- Run the coverage check, and fix what it prints:

  ```sh
  node .claude/skills/write-spec/check-coverage.js specs/NNN-short-name
  ```
