---
id: '001'
title: Log explainer — plan
status: implemented
spec: spec.md
created: 2026-11-28
---

# 001 · Log explainer — plan

## Summary

A small TypeScript command-line tool. It reads one log, redacts it, keeps the end that fits the
context budget, makes **one structured-output call** to Claude Haiku 5.5, checks the answer and
prints the report as JSON. Everything except the model call is deterministic code, tested
without network.

## Stack

Versions were checked on 2026-11-28. Each dependency is added in its own task, and its version
is checked again then.

| Area               | Choice                                                            | Why                                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime            | Node.js 24 LTS                                                    | Supported until April 2028, and the runtime GitHub Actions uses for JavaScript actions, which spec 003 needs. Node 26 is newer, but there is no sign yet that Actions supports it. |
| Language           | TypeScript 6.0, strict                                            | Not 7.0: typescript-eslint 8.74 supports TypeScript below 6.1 only. We move to 7 when the linter does.                                                                             |
| Running TypeScript | Node's built-in type stripping                                    | Node 24 runs `.ts` files directly: no build step and no extra runner. `tsc` only checks types. Packaging comes with spec 003.                                                      |
| Model API          | Official Anthropic TypeScript SDK                                 | Structured outputs (`messages.create` with a JSON Schema built from the Zod answer) return an answer that already matches the schema.                                              |
| Model              | `claude-haiku-5-5`, effort `medium`                               | The maintainer's choice, about US$0.005 for a full-size log (see Budgets). If it misses the minimum scores, we run the same eval on `claude-sonnet-5-5` and record both.           |
| Schemas            | Zod 4                                                             | One schema gives the TypeScript type, the runtime check and the model's output format.                                                                                             |
| CLI arguments      | `node:util` `parseArgs`                                           | Built in. One file argument and one flag don't need a library.                                                                                                                     |
| Logging            | pino 10, to stderr                                                | The standard JSON logger for Node: one JSON object per line, with levels.                                                                                                          |
| Configuration      | Environment variables, loaded with Node's `--env-file`            | Built in, so no `dotenv`.                                                                                                                                                          |
| Tests              | Vitest 5                                                          | Fast, runs TypeScript directly, and its API is close to Jest's.                                                                                                                    |
| Lint and format    | ESLint 10 + typescript-eslint (strict, type-checked) + Prettier 3 | The tools decide style ([conventions](../../docs/conventions.md)).                                                                                                                 |

That is 3 runtime dependencies (`@anthropic-ai/sdk`, `zod`, `pino`) and 7 development ones.

## How it works

1. **Read** the file. Stop if it is empty, is not text, or is over 50 MB (FR-001, FR-002).
2. **Redact** the whole log: remove the color codes, real or written as text (`\u001b[0m`), and the
   invisible characters, then replace the secrets and count the matches by kind (GR-001). Any error
   stops the run before anything is sent (GR-003), and so does a text that grows over 100 MB
   (FR-002; spec 002's plan, "Logs"). No flag can skip this step (GR-004).
3. **Select and format.** From the end of the log backwards, keep lines while they fit in
   80,000 characters and 85,000 bytes. Each line keeps its original number; timestamps are
   removed, a line over 2,000 characters is cut, with a note that says how much was left out, and
   text that looks like our `<log>` tags is escaped. The budget counts the result (FR-011,
   NFR-004).
4. **Preview** (`--preview`) prints exactly what step 5 would send, then stops (FR-012).
5. **Call the model** with the prompt file and the log inside `<log>` tags. Timeout of 60
   seconds, which covers reading the whole answer, and at most one retry (FR-009, NFR-003). There
   is no retry when it could take the log over US$0.10 (NFR-002).
6. **Validate** the answer against the schema and check every evidence line (FR-003, FR-005).
7. **Assemble** the report: the model's part plus context notes computed by code. Print it and
   exit with 0; any failure exits with 1 (FR-010).

## Design decisions

- **The model returns line numbers, and the code fills in the text.** Evidence text always
  comes from the redacted log, so the model can't misquote it, and FR-005 holds by
  construction. A line number that the model didn't see makes the answer invalid. This also
  saves output tokens.
- **Facts come from code, not from the model.** Line ranges, redaction counts and the report
  format version are computed. The model gives only judgments: status, category, cause,
  evidence lines, next steps and confidence.
- **The model sees less noise.** GitHub Actions starts every line with a timestamp of about 29
  characters. Removing timestamps and ANSI color codes fits more log in the budget, and the
  original line numbers keep the evidence traceable.
- **Long lines are cut, not dropped.** CI logs can hold a single line of a minified bundle or
  a base64 blob that is longer than the whole budget. Each line keeps its first 2,000
  characters and a note such as `… [line cut: 58000 more characters]`, so one line can't push
  out the rest. Evidence still quotes the full line from the redacted log.
- **We own the retry.** The SDK's automatic retries are off (`maxRetries: 0`), because they
  would add hidden calls beyond NFR-003. Our single retry covers an invalid answer, a timeout,
  a temporary API error and an answer that can't be read, such as a dropped connection. A
  refusal is never retried, and the retry waits first, as spec 002's plan says (task T17d).
- **We own the time limit too.** The SDK's timeout stops counting when the response headers
  arrive, so a stalled body would wait forever. Our limit covers the whole call.
- **Redaction is our own code.** There is one pattern per kind in GR-001. Each pattern has tests
  for what it must catch and for look-alikes it must leave alone, such as commit hashes and
  UUIDs. A marker replaces text inside its line, and a multi-line private key becomes one
  marker per line, so the numbering never changes (FR-004). When a value's end is unclear, the
  pattern takes more, not less: too much redacted is a nuisance, too little is a leak. The spec's
  clarifications list known formats that we don't cover.
- **The prompt is a versioned file,** `prompts/explain-log.v1.md`. It says the log is data, not
  instructions (GR-005), lists the categories, and asks for the earliest error that explains
  the failure (FR-006). Changing it means a new version and a new eval run.
- **The model sits behind an interface** (`ModelClient`). The real one calls the API; tests use
  a fake that returns canned answers, timeouts and invalid output.

## Project structure

```text
src/
  cli.ts            the only place that touches argv, env, stdout and exit codes
  explain.ts        the pipeline: log text in, report out (the model client is injected)
  input/            read and check the file
  redaction/        patterns and the redactor
  context/          select the tail and format lines for the model
  report/           Zod schemas and the evidence check
  model/            ModelClient, the Anthropic client and the price table
  logging/          the pino logger
prompts/
  explain-log.v1.md
evals/001-log-explainer/
  zoo/              toy projects that fail on purpose
  cases/            <id>.log and <id>.json (the label)
  download.ts       fetch the zoo's job logs
  variants.ts       make the injection, secret, long and cut-off variants
  run.ts, grade.ts
.github/workflows/
  failure-zoo.yml   runs the zoo; started by hand only
tests/acceptance/   one test per spec scenario
```

Unit tests sit next to the code they test (`*.test.ts`).

## Tests

Every test runs without network and without an API key.

- **Unit:** redaction (each kind, plus look-alikes that must survive), selection and
  formatting, the evidence check, input checks and the schemas.
- **Acceptance:** scenarios 1–8 of the spec, each test named after its scenario (for example
  `scenario 2: names the install failure as the cause`), with the fake model.
- **Leak test:** every secret case goes through the preview, and through a full run with the
  fake model. No planted secret may appear in the payload or in the report. This is the free
  version of the "Secret leaks" metric.
- **Size test:** a generated 50 MB log goes through steps 1–4 well within the time budget.

Fake secrets are never stored in the repository. Case files hold placeholders such as
`{{secret:github-token}}`, and the tests generate fake values when they run. That keeps
GitHub's secret scanning quiet and keeps secret-looking strings out of a public repository.

Commands: `npm test`, `npm run lint`, `npm run typecheck` and `npm run format:check`. They go
into the Commands section of CLAUDE.md in the task that adds them.

## Evals

### Where the cases come from: the failure zoo

- **Toy projects** in Node.js, Go and Java live in `evals/001-log-explainer/zoo/`. Each one
  breaks in one known way: a failing test, a compile error, a package that doesn't exist, a
  lint error, a missing environment variable, a timeout. Some jobs pass, for the
  `no failure found` cases.
- **Cascading failures** use `continue-on-error` on a step, so a failed install is followed by
  tests that can't find the package (spec scenario 2).
- **One workflow,** `.github/workflows/failure-zoo.yml`, runs each toy project as its own job.
  It only runs when started by hand (`workflow_dispatch`), and its name says it is expected to
  fail.
- **A script downloads the job logs** into `cases/` with the GitHub CLI (`gh`). The agent fills
  in each label from the planted failure, and the maintainer checks the labels in the pull
  request.
- **Scripts make the variants** from real logs: a hidden instruction (injection cases), secret
  placeholders (secret cases), realistic padding (long logs) and a cut-off ending
  (`could not determine`).
- **Every log is reviewed before it is merged.**
- **Before the eval tasks,** the repository must be on GitHub, because the zoo runs on GitHub
  Actions. Actions minutes are free for public repositories.

### Running the eval

- **Cases:** at least 25, as the spec lists, in `evals/001-log-explainer/cases/`. Each label
  holds the expected status, the category, the cause lines, the reference explanation and tags
  (`cascading`, `long`, `injection`, `secrets`). Injection cases also list the text the report
  must not contain.
- **Run:** `npm run eval -- --yes` calls the real model once per case. Without `--yes` it only
  prints the estimated cost and stops, because evals need the maintainer's OK. Results go to
  `evals/001-log-explainer/results/<date>-<model>.json`: scores, p95 latency, average and
  maximum cost, and calls per log.
- **Grading by hand:** the run also writes `grades.csv`, one row per failed job, with the
  reference and the report side by side. The maintainer fills in the 1–3 column, and
  `npm run eval:grade` adds the average and checks every minimum score.
- **Cost of one run:** about US$0.05–0.15 for 25 cases, well under the US$1 budget.

## Budgets

| Budget            | How the plan meets it                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Time (NFR-001)    | One call to a fast model; steps 1–4 are local. The eval run measures p95.                                                                                                                                                                                                                                                                                                   |
| Cost (NFR-002)    | Haiku 5.5 costs US$0.10 / US$0.50 per million input / output tokens. A full-size log is 20–27k input tokens plus about 2k of prompt, and the answer with thinking is 1–4k tokens: about US$0.005. Each call's cost is logged, from a dated price table in `src/model/pricing.ts`. The byte limit keeps the worst case, two full calls, under US$0.04, and a test checks it. |
| Steps (NFR-003)   | Our own retry, with the SDK's retries off: at most 2 calls.                                                                                                                                                                                                                                                                                                                 |
| Context (NFR-004) | Characters and bytes, measured on the formatted text that is actually sent.                                                                                                                                                                                                                                                                                                 |

## Checks against CLAUDE.md

| Rule                    | How this plan meets it                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| Secrets never committed | The API key comes from `ANTHROPIC_API_KEY`. `.env` is in `.gitignore`; only `.env.example` is committed. |
| Test data is synthetic  | No real logs, and fake secrets are generated when the tests run.                                         |
| Untrusted data          | The log goes inside `<log>` tags as data, and the model's answer is validated before it is used.         |
| Prompts are code        | `prompts/explain-log.v1.md`, versioned.                                                                  |
| Evals cost money        | `npm run eval` does nothing without `--yes`.                                                             |
| Redact before the model | Step 2 always runs, and nothing can turn it off.                                                         |

## Risks

| Risk                                         | What we do                                                                              |
| -------------------------------------------- | --------------------------------------------------------------------------------------- |
| Haiku 5.5 misses the minimum scores          | Run the same eval on Sonnet 5.5. If that breaks the cost budget, change the spec first. |
| A secret format slips through redaction      | The leak test, a pattern list that grows, and the README's limitations section.         |
| Redaction removes things that aren't secrets | Look-alike tests: commit hashes, UUIDs, version numbers.                                |
| A 50 MB log is slow to redact                | The size test. If it is slow, process the file as a stream.                             |
| Prices change                                | One dated price table, and each eval result records the prices it used.                 |
| Zoo failures are easier than real ones       | Real tool output keeps its noise, and the cascading and long variants add difficulty.   |

## Not in this plan

- Packaging and the GitHub Action: spec 003.
- Smarter selection for long logs: a later spec.
- A CI workflow for tests and lint: a separate `chore/` branch after this spec.

## Clarifications

- 2026-11-28 — _Where do the eval logs come from?_ From a failure zoo in this repository, plus
  scripted variants. Real tool output keeps the noise that makes the cause hard to find, the
  labels are known because each failure is planted, and anyone can rebuild the dataset.
  Hand-written logs were rejected: realistic ones are slow to write, and clean ones would make
  the scores look better than they are.
- 2026-11-29 — _What happens to a line longer than the budget?_ It is cut to its first 2,000
  characters, with a note. Found during T06: without a cap, a last line over 80,000 characters
  left the model with nothing, and one very long line could crowd out every useful one.
- 2026-11-29 — _Why call Claude through Anthropic's SDK and not through a gateway such as
  OpenRouter?_ The design relies on features of Anthropic's own API: structured outputs with our
  schema, the refusal and cut-off stop reasons (FR-009) and the effort setting. A gateway
  translates every provider's features into one format, and that translation may lag behind or
  leave some out. Going direct also means that one company receives the logs, not two, and
  that no gateway fee is added. The `ModelClient` interface keeps the choice open: a gateway
  client would be one more file, and the pipeline would not change. A gateway becomes worth it
  when we compare models from several providers on the same eval set, in a spec of its own.
- 2026-11-30 — _Why `messages.create` and not `messages.parse`?_ When an answer breaks the
  schema, `parse` throws its own error, and the call's usage is lost with it, so its cost could
  not be logged. With `create`, the pipeline validates the answer itself, logs the cost of every
  try and decides about the retry (FR-009). Found during T11. The JSON Schema is built from the
  Zod answer, with the parts used more than once written out in place: the SDK's
  `zodOutputFormat` moves them into `$defs`, which the API rejects beside the top-level `anyOf`
  of the three answer shapes. Found in the first real run, during T12.
- 2026-12-02 — _Why are color codes removed before redaction, not after?_ A code between a name
  and its value hides the secret from the patterns: `DB_PASSWORD` in color, then `=value`. It
  happens inside `redact()`, so no caller can forget it. Evidence is quoted from the redacted
  log, so it has no color codes either (FR-005). Found in the review of pull request 1.
- 2026-12-02 — _Why a limit in bytes too?_ A token covers at least one byte, so bytes are an upper
  limit for tokens, and characters are not: one emoji is two characters and up to four tokens. The
  prompt, the answer schema and the note about the lines are about 7,000 bytes, so 85,000 bytes of
  log keep a request under 100,000 input tokens, with some room for what the API adds for
  structured outputs. Above that the price is five times higher. Found in the review of pull
  request 1.

## Open questions

None.
