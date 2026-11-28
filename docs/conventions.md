# Conventions

How we write code in this repository. These rules work for any language. The plan that picks
the stack adds the details for it (tools, libraries, commands).

Process and safety rules live in [CLAUDE.md](../CLAUDE.md), and this file doesn't repeat them.
Keep it to about one page: add a rule when a real case needs it, not before.

## Code style

- The formatter and the linter decide style. A rule that a tool can check goes in the tool's
  config, not in this file. _Why:_ no style debates in review, and no rule gets forgotten.

## Clean code, kept practical

- Organize code by feature (for example redaction, log selection, report), not by technical
  layer. _Why:_ a change to one feature stays in one place.
- Keep the logic apart from input and output (files, network, clock, environment). _Why:_ the
  logic can then be tested fast, without mocks.
- One job per function, and names that say what they mean. Avoid vague names like `data`,
  `handle` or `utils`.
- Clear code over clever code. If a line needs a comment to explain _what_ it does, rewrite
  it.
- No abstraction until the third time you need it. _Why:_ a wrong abstraction costs more than
  a little duplication.

## Errors

- Check input at the edges (arguments, files, configuration, model answers) and fail fast,
  with a clear message.
- Error messages say what went wrong and what the user can do about it. Stack traces appear
  only at `debug` level.
- Never swallow an error. Catch it only to add context or to handle it.
- Expected outcomes are results, not errors. _Example:_ a `could not determine` report is a
  valid answer; a missing log file is an error.
- Validate every model answer against its schema before using it. _Why:_ model output is
  untrusted and can be malformed.

## Logging

- One JSON object per event, with at least the time, level, event name and run id. _Why:_
  logs can be searched, and one run can be followed from start to end.
- Event names are short and stable, such as `model.call.finished`. _Why:_ tests and
  dashboards can rely on them.
- Levels: `error` when a run fails, `warn` when something goes wrong but the run goes on (such
  as a retry), `info` for the main steps of a run, and `debug` for details, off by default.
- Logs go to stderr, and stdout carries only the program's output. _Why:_ other programs read
  stdout, and a log line there would break the JSON.
- Never log secrets, input logs, prompts or full model answers, not even at `debug` level. Log
  sizes, counts and ids instead. To see what the model receives, use the explainer's preview
  (spec 001, FR-012). _Why:_ the logs we read can contain secrets, and our own logs must not
  leak them.
- Every model call logs the model, input and output tokens, cost, latency and attempt number.
  _Why:_ that is how we check each spec's budgets.

## Configuration

- Settings come from environment variables and are read in one place, at startup. _Why:_ one
  place shows every setting, and the rest of the code gets plain values that are easy to test.
- If a setting is missing or invalid, the program stops before doing any work, with a message
  that names the setting.
- A new variable goes into `.env.example` in the same commit that starts using it.

## Tests

- Each acceptance scenario in a spec has at least one test named after it, such as
  `scenario 2: names the install failure as the cause`. _Why:_ that is how we prove a spec is
  `implemented`.
- Test behavior through public functions, not private details. _Why:_ tests then survive
  refactoring.
- Tests never call the network or a real model. Model calls go through one interface, and
  tests use a fake. _Why:_ tests stay fast, free and repeatable.
- Write the failing test first, then the code that makes it pass.
- Evals are not tests. They call real models and cost money, so they run apart from the test
  suite.

## Changing these rules

Change this file first, in a `docs:` commit, and then the code.
