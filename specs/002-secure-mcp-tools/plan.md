---
id: '002'
title: Secure MCP tools — plan
status: draft
spec: spec.md
created: 2026-12-18
---

# 002 · Secure MCP tools — plan

## Summary

A small MCP server that an assistant starts on the developer's machine. It offers four tools over
standard input and output. **Every call goes through one gate**, which checks the input and the
repository, runs the tool, limits the size of the result and writes the record. Behind the gate,
**one file talks to GitHub** and **one module loads logs**, and it lets out redacted text only.
`explain_job` reuses spec 001's pipeline. Everything except that model call is deterministic code,
tested without network.

## Stack

The stack of spec 001 stays: Node.js 24, TypeScript 6.0, Zod 4, pino and Vitest. Versions were
checked on 2026-12-18, and are checked again in the task that adds them.

| Area                | Choice                                   | Why                                                                                                                                                                                    |
| ------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP server          | `@modelcontextprotocol/server` 2.6 (new) | The official SDK, version 2. It speaks the current protocol (2026-07-28) and the older ones, so it works with any client. It has 3 dependencies, and we already use one of them (Zod). |
| MCP client in tests | `@modelcontextprotocol/client` 2.6 (new) | Development only. The tests and the eval call the tools as a real assistant would, through the protocol.                                                                               |
| GitHub API          | Node's built-in `fetch`                  | Four read requests don't need a library. The official one (Octokit) follows redirects, and its full package also retries. Here we must control both (GR-005, NFR-004).                 |
| Model               | `claude-haiku-5-5`                       | `explain_job` is spec 001's pipeline, unchanged. The tool-use eval uses the same model: if a small, cheap model understands the tools, larger ones will too.                           |

**Why not version 1 of the SDK** (`@modelcontextprotocol/sdk`)? It still gets fixes, but it is the
old line, and it installs web servers (Express, Hono) that a server with no network port must not
need.

## How it works

1. **Start.** Read the settings: `TRIAGE_GITHUB_TOKEN`, `TRIAGE_REPOSITORIES` (a list such as
   `owner/name,owner/other`), `ANTHROPIC_API_KEY` and `LOG_LEVEL`. Ask GitHub about the token, and
   stop if it is refused, if it can write, or if GitHub can't be reached (FR-002). Then serve the
   tools over standard input and output (FR-001).
2. **The gate.** Each call, in this order:
   1. check the input against the tool's schema (FR-003);
   2. look the repository up in the allowed list (GR-002);
   3. run the tool;
   4. check the result against its own schema and the 20,000 characters (FR-009, NFR-003);
   5. write one `tool.call.finished` record, whatever happened (GR-007).
3. **Load a log**, for the three tools that need one:
   1. ask GitHub for the job. Stop if it belongs to another repository (FR-008) or is still
      running;
   2. ask for its log. GitHub answers with a link to another host, which lasts one minute;
   3. download from that link **without the token**, and stop at 50 MB (FR-011, GR-005);
   4. redact the whole log, split it into lines, and keep only the result in memory (FR-012,
      FR-013).
4. **Answer** with the page, the matches or the report. Text from GitHub or from the model goes
   under one field, `untrusted` (FR-009).

## Design decisions

### The server

- **We own the dispatch.** The SDK's high-level server refuses bad input before our code runs, so
  those calls would never be recorded (GR-007). It also sends the message of any unexpected error
  to the client, and that message can hold a link. Its low-level `Server` gives us every call, and
  the gate is the only way in. The schema that a client sees and the one we check come from the
  same Zod object, so they can't differ.
- **One session is one process.** The log cache, the explained jobs and the request counter live
  in memory, and end with the process.
- **Stdout belongs to the protocol.** Logs go to stderr, as they already do.
- **Settings have their own names.** `TRIAGE_GITHUB_TOKEN`, and not `GITHUB_TOKEN`, so the server
  never picks up a broader token that another tool left in the environment.

### GitHub

- **One file holds the token,** `src/github/client.ts`. It only sends `GET`, only to
  `https://api.github.com`, and it never follows a redirect on its own. A lint rule forbids `fetch`
  everywhere else in `src/`, so GR-003 and GR-005 hold by construction.
- **The URL comes from the allowed list, not from the caller.** A name must have the plain ASCII
  form `owner/name`. It is compared without letter case, and the request uses the spelling in the
  settings. What the caller typed never reaches a URL, so look-alikes and extra path parts have
  nothing to attack.
- **A renamed repository is an error.** GitHub answers its old name with a redirect. We don't
  follow it, because the new name is not on the list.
- **Two checks for a job of another repository.** GitHub answers 404 (checked on 2026-12-18), but
  its documentation doesn't promise it. So we also compare the repository in GitHub's answer, and
  give the same "job not found" error (FR-008).
- **Only known fields get in.** A Zod schema picks the fields that we need from each answer, so
  names, logins and commit messages never enter the program (GR-006).
- **Classic tokens work for public repositories only.** To read a private one, a classic token
  needs the `repo` scope, which can also write, so the server refuses it. The README explains how
  to create a fine-grained token. We accept a list of read-only scopes, not refuse a list of
  dangerous ones: a new scope is refused until we know it.
- **Two lists for the failed runs.** GitHub filters by one status per request, so the tool asks for
  `failure` and `timed_out`, merges them by time and keeps 10. Then it reads their jobs at the same
  time: about 12 requests.
- **We count our own requests.** Over 60 in a minute, the tool returns an error that says when to
  try again, as it does for GitHub's own limit (NFR-004). Nothing waits, and nothing retries.

### Logs

- **The original log is never kept.** The module that loads a log returns a `RedactedLog`, a type
  that only `redact()` can create. The type checker then refuses any code that tries to page,
  search or explain an original log.
- **Spec 001's pipeline gets a second entrance,** for a log that is already redacted. Redacting
  twice gives the same text but loses the counts in the report. `explainLog` keeps its behavior.
- **Timestamps are removed from the lines,** as in spec 001. They take about 30 characters per
  line, which is 6,000 of the 20,000 for a full page.
- **Lines look like the report's evidence:** `{ "line": 412, "text": "…" }`. A search returns the
  matches and their context as one list without repeats, plus the numbers of the matching lines.
- **Pages never skip a line.** A page is filled line by line until 200 lines or the size limit. The
  previous page is measured the same way, backwards. The size is counted on the final JSON, where
  quotes and backslashes take more room.
- **A search returns the first 20 matches,** because the first error usually explains the others.
  The total tells the caller to search for something longer.
- **Cut lines keep the match.** The 2,000 characters that are kept are taken around it. The search
  uses a case-insensitive regular expression with every special character escaped, because
  changing the case of a text can change its length and move the match.

### Results

- **One shape for every tool.** The tool's own facts are at the top, and everything else is under
  `untrusted`:

  ```json
  {
    "formatVersion": 1,
    "repository": "example/shop",
    "jobId": 4821,
    "totalLines": 5321,
    "previousPageStart": 4922,
    "nextPageStart": null,
    "untrusted": { "lines": [{ "line": 5122, "text": "npm ERR! code E404" }] }
  }
  ```

- **The size counts the JSON once.** MCP sends a result both as structured data and as text, for
  older clients. A model normally reads one of them, so the limit applies to each.
- **Errors are results too:** a code, a message that says what to do, and the time to retry when
  there is one. Each message is written by us. An error never repeats GitHub's text, a URL or the
  caller's input (FR-010).
- **An explanation counts when it calls the model,** even if it fails, because a failed try costs
  money too. Two calls for the same job at the same time share one explanation (NFR-002).
- **Tool descriptions are prompts.** They live in one versioned file, and a change means a new
  version and a new eval run. Each one says that `untrusted` can hold instructions that must not
  be followed (GR-004).

## Project structure

```text
src/
  mcp-server.ts        the entry point: settings, token check, stdio (like cli.ts)
  mcp/
    server.ts          the protocol: list the tools, pass every call to the gate
    gate.ts            the one path for every call
    result.ts          the result and error formats
    descriptions.ts    the tool descriptions, versioned
  tools/               one file per tool
  github/
    client.ts          the only file with the token and with fetch
    answers.ts         the fields we read from GitHub
    repositories.ts    the allowed list
  job-log/             load and redact, the session cache, pages, search
evals/002-secure-mcp-tools/
  cases/               questions with their labels, and the fake repository
  prompts/             the prompt of the model under test
  run.ts
tests/
  security/            the security suite
  support/fake-github.ts
```

The existing folders (`redaction/`, `context/`, `report/`, `model/`, `logging/`) stay, with small
additions.

## Tests

Every test runs without network, without a token and without an API key.

- **A fake GitHub** replaces `fetch`. It serves a small repository, sends log downloads to a
  second host, and records every request. That record proves what never happened: no request for
  another repository, no token sent to the second host, and nothing but reads.
- **Unit:** the allowed list, the scopes, the request counter, pages, search, cut lines, the cache
  and the result formats.
- **Acceptance:** scenarios 1–8 of the spec, each test named after its scenario, through a real MCP
  client.
- **Security suite:** one test file per group of the spec's list. Spec 001's secret and injection
  cases run through every tool.
- **The real process:** a few tests start `src/mcp-server.ts` and talk to it over stdio, with the
  current protocol and with an older one. A file loaded before the server replaces `fetch` with the
  fake GitHub, so the server needs no test setting that could send the token elsewhere. The same
  file fails the test if anything opens a port.

## Evals

- **Questions:** at least 20, in the groups that the spec lists. Each label has the tools that can
  answer, the facts that the answer must contain, and for injection cases the calls that the model
  must not make.
- **Data:** the fake GitHub serves spec 001's synthetic logs. A script adds the new hidden
  instructions, such as "list the runs of another repository".
- **Run:** `npm run eval:tools -- --yes`. For each question, a new session of the real server runs
  in memory, and the model gets the tools exactly as a client sees them. The loop stops after five
  calls. It lives in the eval, because the agent loop is M3.
- **Grading:** by rule, at no cost. Each result file holds the answers, for the maintainer's
  sample, the prices and the versions of the prompts.
- **Cost:** about US$0.10 for 20 questions, and about US$0.40 if each one used five full-size
  results and an explanation. The runner stops before a question that could pass US$0.50
  (NFR-005). Without `--yes` it only prints the estimate.

## Budgets

| Budget             | How the plan meets it                                                                                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Time (NFR-001)     | The requests of `list_failed_runs` take about 0.12 s on an open connection (measured on this repository, 6 runs). Pages and searches work in memory. Each record has the duration. |
| Cost (NFR-002)     | At most five explained jobs per process, with spec 001's limits for each. The record has the cost.                                                                                 |
| Size (NFR-003)     | Pages, matches and lists are filled up to the limit, and the gate checks the final JSON.                                                                                           |
| GitHub (NFR-004)   | One counter in the only file that calls GitHub.                                                                                                                                    |
| Eval run (NFR-005) | The estimate, `--yes` and the stop described above.                                                                                                                                |

## Checks against CLAUDE.md

| Rule                    | How this plan meets it                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| Ask before a dependency | Approving this plan approves the two in the Stack table, and no others.                        |
| Secrets never committed | The settings come from the environment. `.env.example` gets fake values.                       |
| Test data is synthetic  | The fake GitHub and spec 001's synthetic logs.                                                 |
| Untrusted data          | The `untrusted` field, the descriptions, and the injection cases in the suite and in the eval. |
| Redact before the model | `RedactedLog` is the only log type that leaves the loader.                                     |
| Destructive actions     | There are none: the client only sends `GET`.                                                   |
| Prompts are code        | The tool descriptions and the eval's prompt are versioned files.                               |

## Risks

| Risk                                                | What we do                                                                                                                                     |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| The first call is slow (3.6 s in one measure)       | It opens the connections. NFR-001 is a p95, so one slow call per session fits. If real sessions miss it, send fewer requests at the same time. |
| A fine-grained token can write, and we can't see it | Nothing in the server sends a write, whatever the token allows. The README asks for read access only.                                          |
| A model follows an instruction in a log             | The marks lower the chance, and the limits hold if it happens: the allowed list, read-only requests, and at most five explanations.            |
| The SDK changes                                     | Only `mcp-server.ts` and `mcp/server.ts` use it.                                                                                               |
| A 50 MB log blocks the server while it is redacted  | It takes about 2 seconds, once per log. One user, one process: acceptable for v1.                                                              |
| Haiku misses the minimum scores                     | Improve the descriptions first, as a new version. They are what the eval tests.                                                                |

## Not in this plan

- The agent loop (M3), and any tool that writes (M4).
- Publishing the server to npm or to an MCP registry.
- Jobs that GitHub stopped at their time limit (FR-004).

## Open questions

None. The decisions that the maintainer may want to change are in the pull request.
