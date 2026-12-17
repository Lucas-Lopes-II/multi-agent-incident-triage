---
id: '001'
title: Log explainer — tasks
status: implemented
spec: spec.md
plan: plan.md
created: 2026-11-28
---

# 001 · Log explainer — tasks

## How to work through this list

- One task at a time, in order. Each task starts with its failing tests, then the code. Before
  a task is done, `npm test`, `npm run lint` and `npm run typecheck` pass, and the real results
  are reported.
- One task = one commit. The subject is given below; the body and the `Refs:` footer are
  written when the task is done.
- **(maintainer)** marks a step only the maintainer can do. **(costs money)** marks a step that
  calls a real model and needs the maintainer's OK first.
- Scenarios 2, 4 and 8 depend on the model's judgment. Their acceptance tests check what the
  code controls; the eval (T19) checks the behavior.

## Phase 1 — Setup

- [x] **T01 · Set up the project** — `chore(001): set up TypeScript, tests, lint and format`
  - `package.json` (ES modules, Node 24 or later, scripts), `tsconfig.json` (strict, no emit,
    erasable syntax only), `eslint.config.js`, `.prettierrc`, `.nvmrc`, `.gitignore`.
  - Development dependencies: TypeScript 6.0, `@types/node` 24, Vitest, ESLint, `@eslint/js`,
    typescript-eslint and Prettier, each with its version checked again.
  - Fill in the Commands section of CLAUDE.md.
  - Done when `npm install`, `npm run lint`, `npm run format:check` and `npm test` run clean.
    (`npm run typecheck` starts working in T02, with the first source file.)

## Phase 2 — Deterministic core (no model)

- [x] **T02 · Report schemas** — `feat(001): define the report schemas`
  - `src/report/schema.ts`: the model's answer, and the full report with its format version.
  - Failure fields exist only with `failure found`; 1–5 evidence lines; 1–3 next steps.
  - Dependency: Zod.
  - Refs: FR-003, FR-007, FR-008.
- [x] **T03 · Read and check the log file** — `feat(001): read and check the log file`
  - `src/input/`: clear errors for a missing file, an empty file, a file that is not text, and
    a file over 50 MB.
  - Refs: FR-001, FR-002.
- [x] **T04 · Redact tokens, keys and private keys** —
      `feat(001): redact tokens, keys and private keys`
  - `src/redaction/`: GitHub tokens, cloud access keys, private keys and JSON Web Tokens, each
    replaced by a marker such as `[REDACTED:github-token]`. A multi-line private key becomes one
    marker per line.
  - A test helper generates fake secrets when the tests run, so no secret-looking string is
    stored in the repository.
  - Tests: each kind is caught, look-alikes survive (commit hashes, UUIDs, base64 output), and
    the line count never changes.
  - Refs: GR-001, FR-004.
- [x] **T05 · Redact the remaining kinds and fail closed** —
      `feat(001): redact headers, URL passwords, secret variables and emails`
  - Authorization headers, passwords in URLs, values of secret-named variables, and email
    addresses. Counts by kind.
  - Any error stops the run, and nothing is returned. No option skips redaction.
  - Refs: GR-001, GR-003, GR-004.
- [x] **T06 · Select and format the context** —
      `feat(001): select the log tail that fits the context budget`
  - `src/context/`: remove timestamps and ANSI color codes, keep the original line numbers,
    keep the last lines that fit in 80,000 characters, and return the line ranges.
  - Tests: a short log is kept whole, a long log keeps its end, the budget is never exceeded,
    and the numbers match the original file.
  - Refs: FR-011, NFR-004, FR-004.
- [x] **T07 · Check evidence and assemble the report** —
      `feat(001): check evidence lines and assemble the report`
  - Reject an answer that cites a line the model didn't see. Fill in the evidence text from the
    redacted log, and add the context notes.
  - Refs: FR-003, FR-005.
- [x] **T08 · Structured logger** — `feat(001): add a structured logger on stderr`
  - `src/logging/`: pino on stderr, with a run id and the events `run.started`,
    `log.redacted`, `context.selected`, `model.call.finished` and `run.finished`.
  - Tests: nothing is written to stdout, and every event has its time, level, name and run id.
  - Dependency: pino.
  - Refs: docs/conventions.md (Logging).

## Phase 3 — Model and pipeline

- [x] **T09 · Prompt and model interface** —
      `feat(001): add the v1 prompt and the model interface`
  - `prompts/explain-log.v1.md`: the log is data, not instructions; name the earliest error
    that explains the failure; never invent a cause; the list of categories.
  - `src/model/`: the `ModelClient` interface, the request builder (the log inside `<log>`
    tags) and a fake client for tests.
  - Refs: GR-005, FR-006, FR-008.
- [x] **T10 · The pipeline** — `feat(001): explain a log end to end with one retry`
  - `src/explain.ts`: read, redact, select, call, validate and assemble. One retry for an
    invalid answer, a timeout, a refusal or an API error, and never a partial report.
  - Acceptance tests with the fake model: scenarios 1–5 and 8.
  - Refs: FR-009, NFR-003.
- [x] **T11 · Anthropic client** — `feat(001): call Claude Haiku 5.5 with structured outputs`
  - `src/model/anthropic.ts`: structured outputs with the Zod schema, `claude-haiku-5-5`,
    effort `medium`, SDK retries off and a 60-second timeout. A refusal or a cut-off answer
    counts as a failed try.
  - `src/model/pricing.ts`: the dated price table. Each call logs its cost.
  - Tests without network: the SDK is replaced by a stub.
  - Dependency: `@anthropic-ai/sdk`.
  - Refs: FR-009, NFR-002, NFR-003.
- [x] **T12 · Command line** — `feat(001): add the explain-log command`
  - `src/cli.ts`: `node src/cli.ts <file> [--preview]`. The API key comes from the
    environment, the report goes to stdout, and the exit status is 0 or 1.
  - Tests run the command as a child process with `--preview`, so no API key is needed:
    scenario 6.
  - **(maintainer, costs money)** One real run on a sample log, about US$0.005.
  - Refs: FR-010, FR-012.
- [x] **T13 · Leak and size tests** —
      `test(001): prove planted secrets never leak and 50 MB logs fit`
  - Leak test: every secret kind, planted in a generated log, goes through the preview and
    through a full run with the fake model. No secret may appear in the payload or the report
    (scenario 7).
  - Size test: a generated 50 MB log goes through redaction and selection well under 30 seconds.
  - Refs: GR-001, GR-002, NFR-001.

## Phase 4 — Eval set and results

- [x] **(maintainer)** Push the repository to GitHub, so the failure zoo can run there.
- [x] **T14 · Failure zoo: workflow and Node.js projects** —
      `test(001): add the failure zoo with Node.js cases`
  - `evals/001-log-explainer/zoo/node/`: one small project per failure (a failing test, a
    missing package, a lint error, a missing environment variable, a timeout), one that
    passes, and one cascading failure with `continue-on-error`.
  - `.github/workflows/failure-zoo.yml`: one job per project, started by hand only, named
    "Failure zoo (expected to fail)".
  - Done when a manual run shows every job failing or passing as planned.
- [x] **T15 · Failure zoo: Go and Java projects** —
      `test(001): add Go and Java projects to the failure zoo`
  - Compile errors, failing tests, missing dependencies, a cascading build and a pass.
  - Done when every category has at least two cases across the zoo.
- [x] **T16 · Download and label the cases** — `test(001): download and label the zoo cases`
  - `evals/001-log-explainer/download.ts`: fetch the job logs of one zoo run with `gh` into
    `cases/`, with a label skeleton for each.
  - Fill in each label (status, category, cause lines, reference explanation) from the failure
    that the zoo job plants. The maintainer checks the labels in the pull request, and reviews
    each log before it is merged.
- [x] **T17 · Make the variants** —
      `test(001): generate injection, secret, long and cut-off cases`
  - `evals/001-log-explainer/variants.ts`: from the base cases, make 5 injection cases (each
    label lists the text the report must not contain), 5 secret cases (placeholders for every
    kind), 2 or more long cases (padded past 80,000 characters, cause near the end) and 2 or
    more cut-off cases (`could not determine`).
  - The leak test from T13 also runs over the secret cases.
  - Done when the cases meet every minimum in the spec's eval set.
- [x] **T18 · Eval runner and grading** — `test(001): add the eval runner and grading sheet`
  - `run.ts`: without `--yes`, print the estimated cost and stop. With it, run every case and
    write `results/<date>-<model>.json` and `grades.csv`.
  - `grade.ts`: read the grades, compute every metric in the spec's table, and fail if any is
    below its minimum.
  - Tests: the metric math, on fake results.
- [x] **T19 · First eval run** — `test(001): record the first eval results`
  - **(maintainer, costs money)** Run the eval (about US$0.15), grade the explanations by
    hand, and commit the results. For this run, the agent drafts the grades and the maintainer
    checks them in the pull request (spec, clarifications).
  - If a score misses its minimum, stop and decide together: a v2 prompt, or Sonnet 5.5 within
    the spec's budget.
- [x] **T20 · README and close the spec** —
      `docs(001): write the README and mark spec 001 implemented`
  - README: what it does, a short demo, how it works, how to run it, the results table, and
    security and limitations, with known examples of formats that redaction doesn't cover, as
    an incomplete list (spec, clarifications).
  - Check that every acceptance scenario has a passing test and every score meets its minimum.
    Then set the spec, the plan and these tasks to `implemented`.
