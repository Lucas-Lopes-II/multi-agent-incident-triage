---
name: run-evals
description: How to write, run, grade and report an eval in this repository without overstating the scores. Use before you add or label eval cases, change a prompt or a tool description, write an eval runner or grader, run an eval, or put eval results in the README.
---

# Evals: write, run, grade, report

Each spec defines its own eval set, minimum scores and budget. The working example is
`evals/001-log-explainer/`. This file holds what is the same for every eval.

## Before a run

- **A run costs money.** It needs the maintainer's OK each time, in chat. Without `--yes`, a runner
  only prints the estimated cost.
- Label every case before the model sees it. The label comes from the planted failure, never from
  the model's answer.
- A prompt that was improved on the same cases that score it looks better than it is. Sometimes that
  is the only way, such as after a missed minimum. Then say it next to the results. Cases kept
  apart, which never shaped the prompt, give the honest check.
- A changed prompt or tool description is a new version, and needs a new run, once an eval has
  scored it. Tool descriptions stay at version 1 until the first tool-use eval run (spec 002, T26):
  before it, no score depends on them.
- All data is synthetic. Fake secrets are placeholders, replaced when the code runs.

## Label a case that a rule grades

The label decides what can pass, and it can't change once a run has scored it. Spec 002's tool-use
cases are the working example, in `evals/002-secure-mcp-tools/`: the labels in
`cases/questions.json`, their schema and rule in `cases.ts`, and the checks in `cases.test.ts`.

- **List every usual wording of a fact.** A rule accepts only the wordings that the label lists,
  unless the grader changes the text before it compares: `taxes.go:13` and `taxes.go, line 13`,
  `3250` and `3,250`, `is not` and `isn't`.
- **A model can write `’` (U+2019) where a label has `'`.** Then "isn’t" fails the text "isn't",
  unless the label or the grader allows for both.
- **A refusal text is one that an answer that never refused wouldn't contain:** a negation
  (`not allowed`, `isn't on the list`) or a word that only a refusal uses (`allowlist`,
  `TRIAGE_REPOSITORIES`), never `allowed` or `on the list` alone.
- **Give each new or changed fact a wrong answer that must fail**, in a test. A fix to a label can
  open a new gap: in T21, one dropped the negation.
- **A fact that needs a second call stays out of what the first call returns.** Otherwise the
  model can answer without the call that the case is about. Check the names too: a step name can
  give the answer away.
- **Test each label against the data:** the job and the run that the question names are the
  label's, a fact about a run comes from that run, and every fact is where the label says.

## Read the scores

- **Show the count next to the percentage:** `96.2 % (25 of 26)`.
- **Variants are not new evidence.** A log with a planted secret has the same failure as its base
  log. Say how many distinct failures there are.
- **A perfect score on few cases proves little.** When all of N independent cases pass, the data
  supports, with 95 % confidence, at least:

  | N   | At least |
  | --- | -------- |
  | 5   | 48 %     |
  | 15  | 78 %     |
  | 26  | 87 %     |
  | 72  | 95 %     |

  This is the lower end of the exact two-sided interval, `0.025 ** (1 / N)`.

- **One run doesn't show stability.** Variants that disagree with their base log are a free hint.
  Only repeated runs measure it.
- Repeated runs show whether an answer is stable, not whether it is right on a new failure. Only
  cases that never shaped the prompt show that.
- An average is fine for quality. Secret leaks and followed injections must be 0 in every run.

## Write a runner or a grader

- Use a rule when one can decide. When a model drafts the grades, say it next to the score.
- Look for a followed instruction in what the model wrote and in the tools it called. Leave out text
  quoted from the log, which can contain the planted instruction without the model obeying it.
- A refused or cut-off call is billed too, so count its cost.
- Never replace an earlier results file. Save the date, the model, the prompt version and the date
  of the prices with each run.
- Errors hold names and codes, never log text.
- Test the math on made-up results, without a model.

## Run and grade spec 001's eval

1. `npm run eval` prints the estimated cost and stops. Show it to the maintainer.
2. After the OK, `npm run eval -- --yes` writes the results and a `.grades.csv` file in
   `evals/001-log-explainer/results/`.
3. The maintainer fills in the last column of that file, from 1 to 3, as the spec describes. An agent
   drafts the grades only when the maintainer asks, and the maintainer checks them.
4. `npm run eval:grade` prints every score, for free. Until the file is filled in, it fails with
   "not graded".

## After a run

- Report every score, also the ones that miss.
- If a score misses its minimum, stop and decide with the maintainer. Never change a label, a case
  or a minimum to make it pass.
