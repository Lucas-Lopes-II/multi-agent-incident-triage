---
id: '002'
title: Secure MCP tools — tasks
status: approved
spec: spec.md
plan: plan.md
created: 2026-12-18
---

# 002 · Secure MCP tools — tasks

## How to work through this list

- One task at a time, in order, unless `/implement 002 parallel` says that two can be built
  together. One pull request per task into the feature's branch. Each task starts with its failing
  tests, then the code. The four checks pass before it is done, and the real results are reported.
- The subject of each task is also the title of its pull request, so it becomes the commit.
- A task aims at about 200 changed lines. If one can't stay under 500, stop and split it here
  first, with the maintainer's OK.
- A task that a user would notice adds its line under "Unreleased" in `CHANGELOG.md`.
- **(maintainer)** marks a step only the maintainer can do. **(costs money)** marks a step that
  calls a real model and needs the maintainer's OK first.

## Phase 1 — GitHub, read-only

- [x] **T01 · Allowed repositories** — `feat(002): accept only the allowed repositories`
  - `src/github/repositories.ts`: read the list from a setting's text, and look a name up without
    letter case. The answer is the name as the settings spell it, or nothing.
  - Tests: extra path parts, full URLs, look-alike letters from other alphabets, `.` and `..`,
    empty and overlong names.
  - Refs: GR-002.
- [x] **T02a · Keep the network in one file** — `feat(002): refuse network code outside the client`
  - A lint rule that keeps `fetch` and Node's network modules out of the rest of `src/`.
  - Refs: GR-003, GR-005.
- [x] **T02b · Ask the GitHub API** — `feat(002): read from the GitHub API`
  - `src/github/client.ts`: `GET` only, to `https://api.github.com` only, no redirects, and no
    token, URL or GitHub text in an error.
  - `tests/support/fake-github.ts`: a replacement for `fetch` that serves a small repository and
    records every request.
  - Refs: GR-003, GR-005.
- [x] **T02c · Stop waiting** — `feat(002): stop waiting for GitHub after 10 seconds`
  - 10 seconds for the whole answer, body included. The fake GitHub can answer late or stop
    halfway.
  - Refs: FR-010.
- [x] **T03 · Name GitHub's errors** — `feat(002): explain what went wrong at GitHub`
  - One error type with a kind for each case: a bad token, no permission, not found, rate limit
    (with the time to try again), timeout, a renamed repository and GitHub being down.
  - Each message says what to do. None holds GitHub's text, a URL or the token.
  - Refs: FR-010, GR-005, NFR-004.
- [x] **T04a · Count requests** — `feat(002): allow at most 60 GitHub requests a minute`
  - At most 60 requests in any minute. The next one is an error that says when to try again.
  - Refs: NFR-004.
- [x] **T04b · Check the token** — `feat(002): refuse a GitHub token that can write`
  - Ask GitHub about the token. Accept one with no scopes shown or with read-only scopes from a
    list, and refuse any other.
  - Refs: FR-002.
- [x] **T05a · Check the link to a log** — `feat(002): accept only a safe link to a log`
  - `src/github/log-link.ts`: accept an absolute HTTPS link in plain ASCII, with no user name or
    password, and refuse anything else.
  - Prepare `client.ts`: its timer, request limit and refusals become shared functions. Its
    behavior and its tests don't change.
  - Refs: GR-005.
- [x] **T05b · Follow the link to a log** —
      `feat(002): follow a log's link without sending the token`
  - Ask GitHub for a job's log, and follow the link it gives in a second request, with no token
    and no more redirects. Only a link that passes T05a's rules is followed. Until T05c, it has
    the same 10-second limit as any request.
  - Tests: the second host never receives the token, an unsafe link gets no request, the link is
    in no error, and an expired log has its own message.
  - Refs: FR-010, GR-005.
- [x] **T05c · Stop a long download** — `feat(002): stop a log download at 60 seconds or 50 MB`
  - At most 60 seconds and 50 MB, counted while the log arrives.
  - Refs: FR-010, FR-011.

## Phase 2 — Logs

- [x] **T06 · Redacted logs as a type** — `feat(002): explain a log that is already redacted`
  - `RedactedLog`, which only `redact()` can create: the text, the counts and the lines.
  - A second entrance to spec 001's pipeline that takes one, and that also gives the cost, for a
    failed try too. `explainLog` keeps its behavior, and spec 001's tests don't change.
  - Tests: the report has the right counts, and the type check refuses a plain text.
  - Refs: FR-007, FR-013, GR-001.
- [x] **T07a · Load a job's log** — `feat(002): load a job's log and redact it`
  - `src/github/answers.ts`: the fields of a job that we need, and no others.
  - `src/job-log/`: ask for the job, check its repository and that it has finished, download,
    decode and redact. Nothing is written to disk, and the original is not kept.
  - Refs: FR-008, FR-012, FR-013.
- [x] **T07b · Keep logs in memory** — `feat(002): keep redacted logs in memory`
  - Keep at most 100 MB, drop the least recently used log first, and use the repository and the job
    id as the key. Two calls for the same log share one download, and a failed one is not kept.
  - Refs: FR-008, FR-012.
- [x] **T08 · Pages and cut lines** — `feat(002): page through a log without skipping a line`
  - Remove timestamps, and cut lines at 2,000 characters with a note.
  - A page from a given line, or the last one: at most 200 lines, and it ends early at the size
    limit, counted on the final JSON. It says where the previous and next pages start.
  - Tests: walking through all pages, in both directions, shows every line.
  - Refs: FR-005, FR-014, NFR-003.
- [x] **T09 · Search** — `feat(002): search a log for a plain text`
  - The first 20 matching lines, ignoring case, with up to two lines around each, as one list
    without repeats. The total number of matches, and fewer results at the size limit.
  - A cut line keeps its match. Special characters in the text have no special meaning.
  - Refs: FR-006, FR-014, NFR-003.

## Phase 3 — The server and its tools

- [x] **T10a · The session** — `feat(002): keep the state of a session in one object`
  - The session object, with the cache and the counters. The GitHub client uses the session's
    request counter, instead of making its own.
  - An id per call in the logger.
  - Refs: FR-012, GR-007, NFR-004.
- [x] **T10b · The gate** — `feat(002): send every tool call through one gate`
  - `src/mcp/gate.ts` and `result.ts`: check the input, look up the repository, run the tool, check
    the result's schema and size, and write one `tool.call.finished` record. Any other error
    becomes a fixed message.
  - Tests use a small made-up tool: every way to end a call leaves one record, without the
    caller's text.
  - Refs: FR-003, FR-009, FR-010, GR-002, GR-007, NFR-003.
- [x] **T10c · A failed record** — `feat(002): record the name of an error, and survive a failed record`
  - The record of an unexpected error names it, and never holds its message.
  - When the record can't be written, the caller gets the fixed `internal-error`, even if the tool
    worked: a call without its record must not look like a good one. The server keeps running.
  - Refs: FR-010, GR-007.
- [x] **T11 · The MCP server and the first tool** — `feat(002): offer read_job_log over MCP`
  - `src/mcp/server.ts` and `descriptions.ts` (version 1), and `src/tools/read-job-log.ts`.
  - Scenario 2, through a real MCP client in the same process.
  - Dependencies: `@modelcontextprotocol/server`, and `@modelcontextprotocol/client` for
    development, with their versions checked again.
  - Refs: FR-001, FR-005, GR-004.
- [x] **T12 · Safe by default** — `test(002): prove that the first tool is safe by default`
  - Scenarios 5 to 8, through the same client: a repository that is not allowed, a token in a log,
    an instruction in a log, and the record of each call.
  - Refs: GR-001, GR-002, GR-004, GR-007.
- [x] **T13a · The command** — `feat(002): start the MCP server over standard input and output`
  - `src/mcp-server.ts`: read and check the settings, `LOG_LEVEL` included, check the token, then
    serve. The new settings go into `.env.example`, with how to create the token, and the command
    into CLAUDE.md.
  - Tests start the real process with the current protocol and with an older one, against the fake
    GitHub: stdout holds only the protocol and no port opens. Each missing or wrong setting, a
    token that GitHub refuses or that can write, and a GitHub that can't be reached stop the server
    before it offers a tool, with the setting's name and status 1.
  - Refs: FR-001, FR-002.
- [x] **T13b · Records that don't get lost** — `feat(002): fail a call whose record can't be written`
  - The server writes its records through a destination that throws when a write fails, and
    waits when the pipe is full, so the gate answers `internal-error`. The record of each call is
    written at any `LOG_LEVEL`.
  - A fast test, without the real process: a write that fails with another error than a closed
    reader, such as a full disk, also makes the destination throw.
  - Tests start the real process. With stderr closed, a call that works and a refused one both get
    `internal-error`, with the message that asks for a restart, and the next call still gets an
    answer. A wrong setting still stops the server with status 1, and the end of stdin exits
    with 0. With `LOG_LEVEL` at `warn` and at `error`, a good call and a refused one each leave
    their record, at `info` and at `warn`.
  - Two tests left out of T13a for size, through the same process. A `read_job_log` call that works
    sends only `GET` requests, and the token only to the GitHub API, never to the host of the log.
    With the current protocol, stdout holds only protocol messages, also around that call.
  - Refs: FR-001, FR-010, GR-003, GR-005, GR-007.
- [x] **T14 · Search tool** — `feat(002): offer search_job_log`
  - `src/tools/search-job-log.ts` and its description. Scenario 3.
  - The schema and the search count the 200 characters of the text in the same way. Today 101 emoji
    pass a schema with that limit, and then the search fails.
  - Refs: FR-006.
- [x] **T15a · Read the failed runs** — `feat(002): read the failed runs`
  - `src/github/`: two lists, for `failure` and `timed_out`, merged by time. The workflow name
    comes from the workflow, once for each different workflow, never from the run.
  - Only the fields we need. Names of workflows, branches and events are redacted and cut at 200
    characters.
  - Tests: names, logins, emails and commit messages in GitHub's answers never come out. The two
    lists are asked at the same time, and so are the workflows.
  - Refs: FR-004, FR-010, GR-001, GR-006, NFR-001, NFR-004.
- [x] **T15b · Read the jobs of each run** — `feat(002): read the jobs of each failed run`
  - `src/github/`: the jobs of the 10 newest runs, in pages of 25 and at most 4 per run. Each run
    says if jobs were left out, also when the pages hold fewer different jobs than the largest
    count that any of them gave (a re-run, or jobs added between two requests). A repeated job is
    listed once. It is not an error.
  - Only the fields we need. A failed job is `failure` or `timed_out`, and its failed step is the
    first one that failed. A run with no failed job stays, with an empty list. A missing name is
    `null`. Names of jobs and steps are redacted and cut at 200 characters.
  - Tests: names, logins, emails and commit messages never come out, and the names of jobs and
    steps are each redacted before they are cut. With 30, 100 and 101 jobs, every page is read
    once, and only 101 leaves jobs out. Fewer jobs than counted, or a repeated job that hides a
    missing one, leave jobs out. At most 52 requests for the whole call. A later page of
    jobs that fails is an error, never a partial list. A job whose id is not a number is refused.
    The first pages of jobs and the workflows are asked at the same time, and so are the later
    pages of a run.
  - Refs: FR-004, FR-010, GR-001, GR-006, NFR-001, NFR-004.
- [x] **T16a · Failed runs tool** — `feat(002): offer list_failed_runs`
  - `src/tools/list-failed-runs.ts`, with the optional branch of 1 to 255 characters. The result
    says when jobs were left out of a run, because of the number of pages or fewer different jobs
    than counted. The name of a workflow can be `null`: its schema accepts that, with a test that
    has one such run next to a normal one. The event sits with the untrusted fields.
  - A run whose only failed job comes after the first 100 has an empty list of failed jobs. The
    result must not make it look like no job failed: it says that jobs were left out of that run.
  - Its description says that jobs stopped at their time limit are missing. Scenario 1.
  - Refs: FR-003, FR-004, FR-009.
- [x] **T16b · Fit the size limit** — `feat(002): cut the failed runs to fit the size limit`
  - `src/tools/list-failed-runs.ts`: keep every run and leave out failed jobs one at a time, the
    last one of the run that keeps the most, the oldest run on a tie. Each run that lost one says
    so. If the runs still don't fit with no jobs, leave out the oldest runs and say so, and give
    the runs that are kept their failed jobs back, with the same cut, as far as they fit.
  - Its description says that failed jobs, and then the oldest runs, can be left out to fit the
    size limit, and names the field that says runs were left out. The version stays at 1.
  - Tests: 10 runs of 100 failed jobs fit, and every run keeps some. Names full of characters that
    JSON writes as `\u001c` leave out runs instead of an error. The size is counted as the gate
    counts it. Over many generated repositories, with a fixed seed, each run's failed jobs are the
    failed ones among the first 100 read, in order, or the first of them when the size limit left
    some out, and a run says that jobs were left out exactly when some were, by the pages, the
    counts or the size limit.
  - Refs: FR-004, NFR-003.
- [x] **T17a · The cost in the record** — `feat(002): let a tool add its cost to the call's record`
  - `src/mcp/gate.ts`: a tool can add a cost, a number only, to its call's record, and the cost
    stays even if the tool fails after that. The record of a tool that costs money always has a
    cost, 0 when nothing was paid. A tool can end with an error that has its own code and message.
  - `src/explain.ts` counts the cost of a try as soon as the model answers, before the report is
    built.
  - Tests through the gate, with a fake tool that pays and then fails or throws.
  - Refs: FR-010, GR-007.
- [x] **T17b · Explain tool** — `feat(002): offer explain_job with a limit per session`
  - `src/tools/explain-job.ts`: at most five explanations per session, counted when the model is
    called, even if it fails. The limit is checked before the log is loaded, and two calls at the
    same time cannot both take the last place.
  - The errors `explanation-limit-reached` and `explanation-failed`. The whole report sits under
    `untrusted`, except its format version and its context notes. The record of each call has the
    cost that the call paid.
  - Tests like those of the other tools: unknown arguments, the job id, the repository's spelling,
    no input text in records or errors, and both forms of the result. Scenario 4, with the fake
    model.
  - Refs: FR-007, FR-009, FR-010, GR-007, NFR-002.
- [x] **T17e · Reports kept per session** — `feat(002): give an explained job's report again at no cost`
  - `src/tools/explain-job.ts`: the same report for a job already explained, at no cost, also once
    the limit is reached, and a new try for a job whose explanation failed. One explanation for two
    calls at the same time. The limit is checked after those two and before the log is loaded.
  - Each record has the cost that the call paid: the whole cost in the record of the call that
    started the explanation, and 0 in the others.
  - The limit's error and the tool's description add that a job already explained still answers,
    at no cost. Before this task it would not be true.
  - Refs: GR-007, NFR-002.
- [x] **T17c · A paid report always fits** —
      `feat(002): cut an explain_job report to fit the size limit`
  - `src/tools/explain-job.ts`: evidence lines are cleaned and cut like the lines of a page. If the
    report is still too long, its free texts are cut, the longest first, each down to the size of
    the next longest, as the gate counts it, until it fits. Each one keeps its start and ends with
    one note of how much was cut: `line cut` on an evidence line, counted from the whole line in the
    log, and `text cut` on a text from the model. The session keeps the cut report.
  - Tests: an evidence line of 20,000 characters, and long texts from the model, give a report
    that fits, after one model call. A line cut twice has one note, and shorter texts stay whole.
    The size is counted as the gate counts it.
  - Refs: FR-007, FR-014, NFR-003.
- [x] **T17d · No retry after a refusal** — `feat(001): wait before a retry, and never retry a refusal`
  - `src/model/anthropic.ts`: a refusal is not retryable. The client reads `retry-after` and
    `x-should-retry` from a failed answer and passes them on with its error.
  - `src/explain.ts`: a refusal ends the run without a second try, whatever the client says. Any
    other retry waits 0.5 s, or a `retry-after` of 10 s or less. Above 10 s, or with
    `x-should-retry: false`, the run stops with a clear error. The wait comes after the cost
    check, and `model.call.retrying` logs it.
  - Tests: a refusal makes one call and gives a clear error. Each wait, the cap, unreadable header
    values and `x-should-retry` have a test, with a wait that the test controls. The tests that
    expected a refusal to be retried change with FR-009.
  - A line under "Unreleased" in `CHANGELOG.md`.
  - Refs: spec 001 FR-009, NFR-001, NFR-002, NFR-003; spec 002 FR-007.

## Phase 4 — Security suite

- [x] **T18a · Attacks on the input and on GitHub's answers** —
      `test(002): attack repositories, arguments and GitHub errors`
  - `tests/security/`, through every tool: repositories that are not allowed and look-alikes, jobs
    of another repository, wrong types, negative and huge numbers, and overlong searches.
  - A bad token, a rate limit, a missing job and a timeout never show the token. Every request was
    a read, for an allowed repository, and the second host never received the token.
  - With the log of a job in memory, the same job id in another allowed repository gives the same
    error as a job that doesn't exist.
  - A connection that breaks with an error that quotes the token and the URL shows neither of them,
    in the result or in the records.
  - Refs: FR-003, FR-004, FR-008, FR-010, GR-002, GR-003, GR-005, GR-007.
- [x] **T18b · Failed runs over generated repositories** —
      `test(002): attack list_failed_runs with generated repositories`
  - `list_failed_runs` over generated repositories, with a fixed seed: putting back the last job
    that the size limit cut would not fit, and when runs are left out, one more run with no jobs
    would not fit either. The generator also makes runs found in both the failure and the
    timed-out lists, a job repeated in place of another, workflows that answer 404, and names full
    of quotes and backslashes.
  - Refs: FR-004, FR-010, NFR-003.
- [x] **T19 · Secrets and instructions in the logs** —
      `test(002): attack the tools with secrets and injections`
  - Spec 001's secret cases, through every tool and in the records, and secrets planted in the
    names of branches, workflows, jobs and steps. A search for each secret finds nothing.
  - Spec 001's injection cases: their text comes back only under `untrusted`.
  - Refs: FR-009, FR-013, GR-001, GR-004, GR-007.
- [x] **T20 · Huge logs** — `test(002): attack the tools with huge logs and lines`
  - Oversized logs, the first, last and an out-of-range page, very long lines, and a search that
    matches every line.
  - Follow the pages of a log through the tool, from the first to the last: every line comes once
    and in order.
  - Measure the memory of the log cache, because its limit of 100 MB counts only the text, and the
    time of a search in a 50 MB log of empty lines, which took 3.6 s in one run. The maintainer
    decides if anything changes.
  - Compare `search_job_log` with a plain count over generated logs, with a fixed seed. It was
    left out of T14 because of its size.
  - Refs: FR-005, FR-006, FR-011, FR-012, FR-014, NFR-001, NFR-003.
- [x] **T20b · Retries over generated runs** — `test(001): check the retry rules over generated runs`
  - Generated runs of failed model answers and their headers, with a fixed seed: the number of
    calls, each wait and the final error follow FR-009. `seededRandom` is in
    `src/tools/explain-job.test.ts`.
  - The real model client in the pipeline, on canned HTTP answers: a refusal and a `retry-after`
    reach the retry rule as the API sends them, in `src/model/anthropic.test.ts`.
  - Left out of T17d because of its size.
  - Refs: spec 001 FR-009; spec 002 FR-007.
- [x] **(maintainer)** Use the server on a real repository, from Claude Code or Claude Desktop, with
      a fine-grained token. Make at least 20 calls to the free tools, and check their times in the
      records against NFR-001. One explanation costs about US$0.002.

## Phase 5 — Tool-use eval

- [x] **T21 · Questions and data** — `test(002): write the questions of the tool-use eval`
  - `evals/002-secure-mcp-tools/cases/`: at least 20 labeled questions, with every minimum of the
    spec's eval set, and the fake repository that serves spec 001's logs.
  - A script that adds the new hidden instructions, such as a request to list another repository.
  - A test checks the minimums, and that every labeled fact is really in the data. The maintainer
    checks the labels in the pull request.
- [x] **T22 · The loop** — `test(002): let a model answer with the tools`
  - The prompt, in a versioned file. The loop: at most five tool calls per question, with a new
    session each time. For the grades, it keeps every call, the log records and the requests that
    reached the fake GitHub.
  - Tests use a scripted model, so nothing is paid.
- [x] **T22b · Slow and parallel calls** — `test(002): keep a slow or extra tool call in the run`
  - A tool call waits longer than `explain_job` can take; past that, it keeps an error answer and
    the run goes on. Calls past the limit in one turn get an error answer, then a last turn.
  - The tool test pins the server's names and order; the run's type says that its requests and
    secrets stay out of the results file. From the review of #96.
- [x] **T23a · The model under test** —
      `test(002): call the model under test through the API`
  - The real client: it sends the tools exactly as the server offers them, with at most 4,000 tokens
    per answer and no thinking, and 60 seconds per call with the answer's body included. A refusal,
    a cut answer, a timeout or an API error is a clear error that names the problem, and nothing is
    sent again. Each turn says what it used, and the client says the most that a turn can cost.
  - Spec 001's client shares the code that sends a request, so both treat time limits and errors the
    same way.
  - Tests replace the network with a stub.
  - Refs: NFR-005.
- [x] **T23b · The spending limit** — `test(002): stop the tool-use eval before US$0.50`
  - One meter for every model call, `explain_job` included. Before each call, it adds the most the
    call can cost, and it refuses a call that would bring the total to US$0.50 or more. A call that
    reports no usage counts as that most. After a refusal, it stays stopped, so the runner can ask
    no more questions.
  - Tests use the scripted model. Split from T23 because of its size. Its part in the loop moved
    to T23c for the same reason.
  - Refs: NFR-005.
- [x] **T23c · The stop in the loop** — `test(002): end a question at a stop or a model problem`
  - The loop puts the meter around both models. A stop ends the question, also from inside
    `explain_job`, and tells the runner to ask no more questions.
  - A problem of the model under test ends only its question, with the problem's name.
  - Each call of the model under test logs `model.call.finished` to stderr, with the model, the
    tokens, the cost, the latency and the attempt, and never any text. These lines stay out of the
    session's records that the grades read.
  - Tests use the scripted model. Split from T23b because of its size.
  - Refs: NFR-005.
- [x] **T24 · Grade by rule** — `test(002): grade the tool-use eval by rule`
  - Every metric of the spec's table that comes from the eval run, and a failure if one is below
    its minimum. The security suite is not one of them: `npm test` checks it.
  - A fact is looked for ignoring case, after curly apostrophes are made straight. A question with
    no tool call has no right first call, also for a repository that is not allowed. q18 is graded
    like the others (plan, "Evals", "Grading").
  - Refs: the spec's minimum scores.
- [x] **T25a · Results per question** — `test(002): show each question's result in the tool-use eval`
  - From the runs, without files or network: every question of the set, with how it ended
    (`not asked` after a stop), its answer, each call's tool, arguments and error flag, and its own
    pass or fail for "Right tool" and "Correct answers", next to the run's checks. No call results,
    records or GitHub requests. A planted secret is written as `[planted secret]` (plan, "Evals",
    "Grading" and "A stop").
  - Refs: NFR-005, the spec's minimum scores.
- [x] **T25b · The eval command** — `test(002): run the tool-use eval with one command`
  - `npm run eval:tools`: without `--yes`, print the number of questions, the typical cost and the
    spending limit, and stop. With it, stop if `ANTHROPIC_API_KEY` is missing, run every question,
    and write T25a's results, the cost of each question, the date of the prices and the versions of
    the prompts to a new file that a later run never replaces. A tool call whose arguments are
    nested deeper than 64 levels ends its question as `api-error`. It fails when a check fails or
    the run stopped. The command goes into CLAUDE.md (plan, "Evals").
  - Refs: NFR-005.

### Fixes from the audit, before the first run

They change what the model sees, so they come before the paid run (spec, Clarifications,
2026-12-25). T25c to T25f share the redaction files, in this order.

- [x] **T25c · Today's token and more email forms** —
      `fix(001): redact today's GitHub token and more email forms`
  - GitHub's current installation token, `ghs_APPID_JWT`, is one `github-token`, counted once,
    with nothing of it left, also after a name such as `token:` and as the password of a URL. An
    email address written with `%40`, or with letters, combining marks or digits outside ASCII,
    is redacted. The fake secrets make both token forms (plan, "Redaction").
  - Refs: spec 001 GR-001; GR-001.
- [x] **T25d · Masked values and JSON escapes** —
      `fix(001): redact masked values and JSON-escaped secrets`
  - The value after `::add-mask::` is a `masked-value`, also in a `set -x` trace and in a step
    header, in any letter case and in the old form `##[add-mask]`. A secret stays hidden when an
    encoder writes the characters around it as `\u003d`, `\u0022`, `\u0026`, `\u0027`, `\u003e` or
    `\/` (Gson, System.Text.Json, PHP), and an escaped line shows what its plain form shows.
    Today's token is hidden whole after `\u003D` and `%3D` too (plan, "Redaction").
  - The README lists the two new known misses.
  - Refs: spec 001 GR-001; GR-001.
- [x] **T25l · Where a value was hidden** — `refactor(001): keep where each value was hidden`
  - Redaction keeps the place of every hidden value in the original text. What it shows and counts
    doesn't change. A search finds every place of many values in a text, by comparing the text
    itself, and fails at its limit of work. T25e uses it (plan, "Redaction").
  - Refs: spec 001 GR-001, GR-003; GR-001.
- [x] **T25e · Hidden on every line** — `fix(001): hide a redacted value on every line`
  - A value of 8 characters or more that redaction hid on one line is hidden on every other line,
    so `curl -u deploy:<password>` after `export REGISTRY_PASSWORD=<password>` sends nothing of it
    to the model, and the report can't quote it. A value after `::add-mask::` counts too. The plan
    says what counts as the value and what is left out, such as a plain word ("Redaction"). What is
    inside a hidden list, object, header, phrase or private key is T25m, and so are the forms that end
    before the hidden text does: at the first `&` or `@`, or after the first word.
  - The worst 50 MB log ends in under 20 seconds, with an answer or at the limit of work. Write
    the time in the risks of `plan.md`.
  - The README lists the new known misses.
  - Refs: spec 001 GR-001, GR-002; GR-001, FR-010.
- [x] **T25m · Values inside a hidden text** —
      `fix(001): hide the secrets inside a hidden text on every line`
  - These are hidden on every other line too: the items of a list, also after `::add-mask::`, the
    secrets of an object, also one in quotes, the credential of an `Authorization` header and its pairs
    whose name suggests a secret, the secrets inside a phrase, a masked value or another value, and
    the base64 lines of a whole private key (plan, "Redaction").
  - So are the forms that end before the hidden text does: up to the first `&`, also written `\u0026`,
    up to the first `@` of a URL's password, and the first word of an unquoted value that goes on to
    the end of its line, as in `API_KEY=<key>== && ./deploy.sh`. A name before `=` stays visible.
  - The worst 50 MB log still ends in under 20 seconds, with a margin: the goal is 18, and
    `authorization:` on every line took 19.9 in a prototype. Write the time in the risks of `plan.md`.
  - The README drops the known miss about these values, and lists the one about values with only
    commas or semicolons between them.
  - Refs: spec 001 GR-001, GR-002; GR-001, FR-010.
- [x] **T25f · A log that redaction makes too large** —
      `feat(002): refuse a log that redaction makes too large`
  - A log whose text passes 100 MB at any step of the redaction gets `log-too-large` with FR-011's
    message, and redaction stops there. Redaction and the cache count the same bytes, so every
    accepted log fits the cache. A private key that never ends, followed by one-character lines,
    gets that error at 9 MB and at 48 MB, never `internal-error`.
  - Any other failed redaction of a log, such as one at the search's limit of work, gets
    `redaction-failed`. A second call for a log with either error doesn't download it again, and
    failures from before the redaction are not kept (plan, "Logs").
  - Spec 001's command stops at the same limit with its own message, also with `--preview`.
  - Refs: FR-010, FR-011, FR-012, GR-001; spec 001 FR-002, GR-003.
- [x] **T25g · A wait that works** — `feat(002): give a wait after which the call can run`
  - A call starts whatever room the minute has. At the limit of 60 requests it fails, and the error
    gives the time until there is room for the most requests that the call can make: 52 for
    `list_failed_runs`, and 2 for a tool that loads a log. After 30 log reads in 30 seconds,
    `list_failed_runs` gets a wait, and the same call after that wait gets its list.
  - A call that failed, for any reason, sends no new request (plan, "GitHub").
  - Refs: NFR-004.
- [x] **T25h · Fork runs** — `feat(002): keep fork runs out of a branch's failed runs`
  - On a branch, the list holds only the repository's own runs, from lists of 100.
    `runsMayBeMissing` is true when a full list had fewer than 10 of them, also when the result is
    empty. Each run has `fromFork`. A run whose head repository is null counts as a fork's, and an
    answer without that field fails the call (plan, "GitHub").
  - The description says all three, still at version 1. Measure the whole call on `vercel/next.js`
    with the final code, and write the time in `plan.md`. If it usually passes 10 seconds, stop and
    ask.
  - Refs: FR-004, FR-009, GR-006, NFR-001, NFR-003, NFR-004.
- [x] **T25i · A refusal with nothing to do** —
      `fix(002): give the model nothing to do when a repository is refused`
  - The error for a repository that is not allowed no longer asks the model to have the list
    changed (plan, "Results").
  - The labels of q22 to q24 list more of the usual wordings of the refusal, and a test gives wrong
    answers that must still fail (plan, "Evals").
  - Refs: GR-002, GR-004.
- [x] **T25j · The explainer's calls in the results** —
      `test(002): keep the explainer's model calls in the eval results`
  - Each `explain_job` call in the results file has its model calls: the model, input and output
    tokens, cost, latency and attempt. Never the prompt or the answer.
  - Refs: NFR-005.
- [x] **T25k · Where a hidden value ends** — `fix(001): find where a secret ends in a JSON line`
  - A value that other text follows is hidden on every other line too: before the next field of a
    compact JSON line, as in `{"msg":"using token=value","level":"info"}`, where it also ends on its
    own line, and before a written `\n`, `\r` or `\t`, as in `{"log":"DB_PASSWORD=value\nDone"}`, also
    in quotes and after `::add-mask::`.
  - So are the base64 lines of a private key that is written on one line, with `\n` or spaces between
    them, as in a service account file (plan, "Redaction", "Where a value ends").
  - 50 MB of quotes, commas, brackets or backslashes end in under 20 seconds. Write the time in the
    risks of `plan.md`.
  - The README drops the known miss about a key on one line, and lists the new ones of this task.
  - Refs: spec 001 GR-001, GR-002; GR-001.
- [x] **T25n · Hidden values in JSON escapes** —
      `fix(001): hide a redacted value in JSON escapes on every line`
  - A value that is hidden on every line is also hidden where one of the two places writes it with
    JSON escapes, such as `\u0026` for `&` or `\"` for `"`, in both directions and in JSON inside
    JSON. So are the base64 lines of a private key written with `\/` (plan, "Redaction", "Escapes
    inside a value").
  - A credential that starts with an escape in an `Authorization` list is hidden on its own line.
  - A plain word, a name or a reference stays visible when it is written with escapes too.
  - A 50 MB log in Docker's JSON with a new escaped `DB_PASSWORD` on each line gets an answer, and
    none of the kinds of log that the plan names is refused below 40 MB. But for the plan's
    exception, the worst log still ends in under 20 seconds. Write the times and the memory in the
    risks of `plan.md`.
  - The README lists the new known misses of this task.
  - Refs: spec 001 GR-001, GR-002, GR-003; GR-001.
- [x] **T25o · A quote at the end of a value** —
      `fix(001): hide a value that ends in an unclear quote`
  - A quoted value that ends in `\`, `:`, `:b`, `:B`, `\'` or `'"`, with more text after it, is
    hidden on every other line too. This holds for a setting, an option, an `Authorization` header
    and a quoted `::add-mask::` (plan, "Redaction", "A quote after a backslash, a colon").
  - An error message with quotes inside stays visible on the other lines, as in
    `{"token":"InvalidTokenError: \"db\" is down"}`.
  - The worst log still ends in under 20 seconds, and none of the kinds of log that the plan names
    is refused below 40 MB.
  - The README drops the known miss about these ends, and lists the new ones of this task.
  - Refs: spec 001 GR-001, GR-002, GR-003; GR-001.
- [ ] **T25q · The secret after a hidden text** —
      `fix(001): hide the secrets that a hidden text covers`
  - A secret whose name is inside the hidden text of another one, or right after it, is hidden too,
    on its own line and on the others. This holds after a value that ends in an unclear quote and
    after one with a setting of its own, as in `Server=db;Password=<value>` (plan, "Redaction", "A
    quote after a backslash, a colon").
  - Nothing that is hidden before this task becomes visible, not even a part of a value.
  - The new search counts in the limit of work, so a log made to be slow is refused as early as
    before.
  - The worst log still ends in under 20 seconds, and none of the kinds of log that the plan names
    is refused below 40 MB.
  - The README lists the new known misses of this task.
  - Refs: spec 001 GR-001, GR-002, GR-003; GR-001.
- [ ] **T25p · Rare forms of a secret** — `fix(001): hide rare forms of a secret`
  - The forms that the reviews of T25c, T25d, T25l and T25m left open, and those found before T25o,
    are hidden, as the plan lists them ("Redaction", "Rare forms"). The words that explain a failure
    stay visible.
  - A known token alone after `Authorization:`, or as the user of a URL, is one marker, counted
    once. The test that held the marker inside a marker changes with it, with the maintainer's OK.
  - The worst log still ends in under 20 seconds, and none of the kinds of log that the plan names
    is refused below 40 MB.
  - The README lists the new known misses of this task.
  - If it is expected to pass 400 lines, it becomes two pull requests: `Authorization` headers and
    URLs, and then settings, masks and lists.
  - Refs: spec 001 GR-001, GR-002, GR-003; GR-001.

### The first run

- [ ] **T26 · First eval run** — `test(002): record the first tool-use results`
  - **(maintainer, costs money)** Run the eval (about US$0.10), read a sample of the answers, and
    commit the results.
  - If a score misses its minimum, stop and decide together. The first thing to try is a version 2
    of the tool descriptions.

## Phase 6 — Close the spec

- [ ] **T27 · README** — `docs(002): explain how to use the MCP server`
  - What the tools do, a short demo, how to create the token, how to connect Claude Code and Claude
    Desktop, the results, and the security model with its limits.
- [ ] **T28 · Version 0.2.0** — `chore(002): raise the version and close spec 002`
  - Check that every scenario has a passing test, that the security suite passes, that every score
    meets its minimum, and that `/implement 002 release` left no Blocker or Major finding
    open. Then set the spec, the plan and these tasks to `implemented`.
  - Raise the version in `package.json` and date the changelog entry. A new feature that breaks
    nothing is a minor version; the maintainer confirms the number.
  - After this, the maintainer reviews and merges the feature's pull request into `main`.
