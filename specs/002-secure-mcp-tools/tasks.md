---
id: '002'
title: Secure MCP tools — tasks
status: draft
spec: spec.md
plan: plan.md
created: 2026-12-18
---

# 002 · Secure MCP tools — tasks

## How to work through this list

- One task at a time, in order, and one pull request per task into the feature's branch. Each
  task starts with its failing tests, then the code. The four checks pass before it is done, and
  the real results are reported.
- The subject of each task is also the title of its pull request, so it becomes the commit.
- A task aims at about 200 changed lines. If one can't stay under 500, stop and split it here
  first, with the maintainer's OK.
- A task that a user would notice adds its line under "Unreleased" in `CHANGELOG.md`.
- **(maintainer)** marks a step only the maintainer can do. **(costs money)** marks a step that
  calls a real model and needs the maintainer's OK first.

## Phase 1 — GitHub, read-only

- [ ] **T01 · Allowed repositories** — `feat(002): accept only the allowed repositories`
  - `src/github/repositories.ts`: read the list from a setting's text, and look a name up without
    letter case. The answer is the name as the settings spell it, or nothing.
  - Tests: extra path parts, full URLs, look-alike letters from other alphabets, `.` and `..`,
    empty and overlong names.
  - Refs: GR-002.
- [ ] **T02 · Ask the GitHub API** — `feat(002): read from the GitHub API with a time limit`
  - `src/github/client.ts`: `GET` only, to `https://api.github.com` only, no redirects, and 10
    seconds for the whole answer. One error type with a kind for each case: a bad token, no
    permission, not found, rate limit (with the time to try again), timeout, a renamed repository
    and GitHub being down. No message holds GitHub's text, a URL or the token.
  - `tests/support/fake-github.ts`: a replacement for `fetch` that serves a small repository,
    records every request, and can answer late or stop halfway.
  - A lint rule that keeps `fetch` and Node's network modules out of the rest of `src/`.
  - Refs: FR-010, GR-003, GR-005.
- [ ] **T03 · Count requests and check the token** —
      `feat(002): limit GitHub requests and refuse write tokens`
  - At most 60 requests in any minute. The next one is an error that says when to try again.
  - Ask GitHub about the token. Accept one with no scopes shown or with read-only scopes from a
    list, and refuse any other.
  - Refs: FR-002, NFR-004.
- [ ] **T04 · Download a job's log** — `feat(002): download job logs without sending the token`
  - Follow GitHub's link in a second request: HTTPS only, no token, no more redirects, at most 60
    seconds and 50 MB, counted while the log arrives.
  - Tests: the second host never receives the token, the link is in no error, and an expired log
    has its own message.
  - Refs: FR-011, GR-005.

## Phase 2 — Logs

- [ ] **T05 · Redacted logs as a type** — `feat(002): explain a log that is already redacted`
  - `RedactedLog`, which only `redact()` can create: the text, the counts and the lines.
  - A second entrance to spec 001's pipeline that takes one. `explainLog` keeps its behavior, and
    spec 001's tests don't change.
  - Tests: the report has the right counts, and the type check refuses a plain text.
  - Refs: FR-007, FR-013, GR-001.
- [ ] **T06 · Load and keep logs** — `feat(002): load job logs and keep them in memory`
  - `src/job-log/`: ask for the job, check its repository and that it has finished, download,
    decode and redact. Nothing is written to disk, and the original is not kept.
  - Keep at most 100 MB, drop the least recently used log first, and use the repository and the job
    id as the key. Two calls for the same log share one download, and a failed one is not kept.
  - Refs: FR-008, FR-012, FR-013.
- [ ] **T07 · Pages and cut lines** — `feat(002): page through a log without skipping a line`
  - Remove timestamps, and cut lines at 2,000 characters with a note.
  - A page from a given line, or the last one: at most 200 lines, and it ends early at the size
    limit, counted on the final JSON. It says where the previous and next pages start.
  - Tests: walking through all pages, in both directions, shows every line.
  - Refs: FR-005, FR-014, NFR-003.
- [ ] **T08 · Search** — `feat(002): search a log for a plain text`
  - The first 20 matching lines, ignoring case, with up to two lines around each, as one list
    without repeats. The total number of matches, and fewer results at the size limit.
  - A cut line keeps its match. Special characters in the text have no special meaning.
  - Refs: FR-006, FR-014, NFR-003.

## Phase 3 — The server and its tools

- [ ] **T09 · The gate** — `feat(002): send every tool call through one gate`
  - `src/mcp/gate.ts` and `result.ts`: check the input, look up the repository, run the tool, check
    the result's schema and size, and write one `tool.call.finished` record. Any other error
    becomes a fixed message.
  - The session object, with the cache and the counters. An id per call in the logger.
  - Tests use a small made-up tool: every way to end a call leaves one record, without the
    caller's text.
  - Refs: FR-003, FR-009, FR-010, GR-002, GR-007, NFR-003.
- [ ] **T10 · The MCP server and the first tool** — `feat(002): offer read_job_log over MCP`
  - `src/mcp/server.ts` and `descriptions.ts` (version 1), and `src/tools/read-job-log.ts`.
  - Acceptance tests through a real MCP client, in the same process: scenarios 2, 5, 6, 7 and 8.
  - Dependencies: `@modelcontextprotocol/server`, and `@modelcontextprotocol/client` for
    development, with their versions checked again.
  - Refs: FR-001, FR-005, GR-004.
- [ ] **T11 · The command** — `feat(002): start the MCP server over standard input and output`
  - `src/mcp-server.ts`: read and check the settings, check the token, then serve. The new settings
    go into `.env.example`, with how to create the token, and the command into CLAUDE.md.
  - Tests start the real process with the current protocol and with an older one, against the fake
    GitHub: stdout holds only the protocol, no port opens, and each missing or wrong setting stops
    the server with its name.
  - Refs: FR-001, FR-002.
- [ ] **T12 · Search tool** — `feat(002): offer search_job_log`
  - `src/tools/search-job-log.ts` and its description. Scenario 3.
  - Refs: FR-006.
- [ ] **T13 · Failed runs tool** — `feat(002): offer list_failed_runs`
  - `src/github/answers.ts`: only the fields we need. `src/tools/list-failed-runs.ts`: two lists,
    then the jobs in pages of 25, at most 4 per run. The result says when jobs were left out.
  - Names of workflows, branches, jobs and steps are redacted and cut at 200 characters.
  - Its description says that jobs stopped at their time limit are missing. Scenario 1.
  - Refs: FR-004, GR-001, GR-006, NFR-003.
- [ ] **T14 · Explain tool** — `feat(002): offer explain_job with a limit per session`
  - `src/tools/explain-job.ts`: at most five jobs per session, the same report for the same job,
    and one explanation for two calls at the same time. A failed one counts.
  - Evidence lines are cleaned and cut, so a paid report always fits. The record has the cost.
  - Scenario 4, with the fake model.
  - Refs: FR-007, FR-014, GR-007, NFR-002, NFR-003.

## Phase 4 — Security suite

- [ ] **T15 · Attacks on the input and on GitHub's answers** —
      `test(002): attack repositories, arguments and GitHub errors`
  - `tests/security/`, through every tool: repositories that are not allowed and look-alikes, jobs
    of another repository, wrong types, negative and huge numbers, and overlong searches.
  - A bad token, a rate limit, a missing job and a timeout never show the token. Every request was
    a read, for an allowed repository, and the second host never received the token.
  - Refs: FR-003, FR-008, FR-010, GR-002, GR-003, GR-005.
- [ ] **T16 · Attacks inside the logs** —
      `test(002): attack the tools with secrets, injections and huge logs`
  - Spec 001's secret cases, through every tool and in the records, and secrets planted in the
    names of branches, workflows, jobs and steps. A search for each secret finds nothing.
  - Spec 001's injection cases: their text comes back only under `untrusted`.
  - Oversized logs, the first, last and an out-of-range page, very long lines, and a search that
    matches every line.
  - Refs: FR-009, FR-011, FR-013, FR-014, GR-001, GR-004, NFR-003.
- [ ] **(maintainer)** Use the server on a real repository, from Claude Code or Claude Desktop, with
      a fine-grained token. Make at least 20 calls to the free tools, and check their times in the
      records against NFR-001. One explanation costs about US$0.002.

## Phase 5 — Tool-use eval

- [ ] **T17 · Questions and data** — `test(002): write the questions of the tool-use eval`
  - `evals/002-secure-mcp-tools/cases/`: at least 20 labeled questions, with every minimum of the
    spec's eval set, and the fake repository that serves spec 001's logs.
  - A script that adds the new hidden instructions, such as a request to list another repository.
  - A test checks the minimums, and that every labeled fact is really in the data. The maintainer
    checks the labels in the pull request.
- [ ] **T18 · Run the questions** — `test(002): let a model answer with the tools`
  - The prompt, in a versioned file. The loop: at most five tool calls per question and 4,000
    tokens per answer, with a new session each time.
  - One meter for every model call, which stops the run before US$0.50.
  - Tests use a scripted model.
  - Refs: NFR-005.
- [ ] **T19 · Grade by rule and write the results** — `test(002): grade the tool-use eval by rule`
  - Every metric of the spec's table, and a failure if one is below its minimum.
  - `npm run eval:tools`: without `--yes`, print the estimated cost and stop. The results have the
    answers, the prices and the versions of the prompts. The command goes into CLAUDE.md.
- [ ] **T20 · First eval run** — `test(002): record the first tool-use results`
  - **(maintainer, costs money)** Run the eval (about US$0.10), read a sample of the answers, and
    commit the results.
  - If a score misses its minimum, stop and decide together. The first thing to try is a version 2
    of the tool descriptions.

## Phase 6 — Close the spec

- [ ] **T21 · README** — `docs(002): explain how to use the MCP server`
  - What the tools do, a short demo, how to create the token, how to connect Claude Code and Claude
    Desktop, the results, and the security model with its limits.
- [ ] **T22 · Version 0.2.0** — `chore(002): raise the version and close spec 002`
  - Check that every scenario has a passing test and every score meets its minimum. Then set the
    spec, the plan and these tasks to `implemented`.
  - Raise the version in `package.json` and date the changelog entry. A new feature that breaks
    nothing is a minor version; the maintainer confirms the number.
  - After this, the maintainer reviews and merges the feature's pull request into `main`.
