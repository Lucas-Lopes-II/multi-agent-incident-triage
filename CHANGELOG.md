# Changelog

What changed for people who use this project, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `src/mcp-server.ts` starts the MCP server over standard input and output. It stops at startup,
  naming the setting, when `TRIAGE_GITHUB_TOKEN`, `TRIAGE_REPOSITORIES`, `ANTHROPIC_API_KEY` or
  `LOG_LEVEL` is wrong, or when GitHub refuses the token, the scopes of a classic token can write,
  or GitHub can't be reached.
- The MCP server records every tool call at every `LOG_LEVEL`. When a record can't be written to its
  error output, the call ends with `internal-error` and a message that asks for a restart, and the
  server keeps running.
- The MCP server refuses a repository that is not on its list with an error that says that only the
  person who runs the server can change the list, and that asks for nothing.
- The MCP server offers `list_failed_runs`: the 10 newest runs of a repository that failed or timed
  out, optionally on one branch, with their failed jobs. A run says when some of its jobs were not
  read, so an empty list of failed jobs never looks like a run where none failed. On a branch, runs
  of forks whose branch has the same name are left out, and `runsMayBeMissing` says when they may
  hide failures of the branch. Without one, `fromFork` marks each run that comes from a fork.
- `list_failed_runs` fits its result in 20,000 characters instead of failing. It keeps every run and
  leaves out the last failed jobs of the runs that have the most, and each run that lost some says
  so. Only when the runs alone don't fit are the oldest ones left out, and `runsLeftOut` says so.
- The MCP server offers `explain_job`: spec 001's report for a job's log, with everything that the
  model wrote under `untrusted`. A session makes at most five explanations, a failed one counts,
  and each call's record has the cost it paid.
- `explain_job` gives a job already explained the same report again at no cost, also after the
  limit is reached, and two calls for the same job at the same time share one explanation. A job
  whose explanation failed is tried again.
- `explain_job` always fits its report in 20,000 characters. Its evidence lines lose GitHub's
  timestamp, unlike spec 001's report, and are cut at 2,000 characters. If the report is still too
  long, its longest texts are cut to about the same size. Each cut text keeps its start and ends
  with a note of how many characters are missing.
- `npm run eval:tools` prints what the tool-use eval of the MCP server would cost: the number of
  questions, a typical cost and the spending limit. With `--yes`, it asks each question and writes
  every answer, call and cost to a new file in `evals/002-secure-mcp-tools/results/`, and it fails
  when a score misses its minimum or the run stopped at the spending limit.
- The MCP server refuses a log with `log-too-large` when hiding its secrets makes it larger than
  100 MB, and with `redaction-failed` when its secrets can't be hidden. It gives the same error for
  the rest of the session, without another download. Before, both could end in `internal-error`.
- When a tool call meets the MCP server's own limit of 60 GitHub requests a minute, the error gives
  the time until the whole call has room, so the same call works then. A call that failed asks GitHub
  for nothing more.

### Changed

- The explainer stops when hiding the secrets of a log makes it larger than 100 MB, also with
  `--preview`, and asks for a shorter part of the log. Before, it went on, or failed with an error
  that didn't say why.
- The explainer, and so `explain_job`, never sends a refused request again, and a refusal costs one
  call. Any other retry waits 0.5 seconds first, or as long as the model's API asks, up to 10
  seconds. When the API asks for longer or says not to retry, the run stops. The explainer's error
  says why, and when to try again; `explain_job` answers `explanation-failed` as before.
- `npm run eval:grade` shows the count behind each percentage, how many distinct failures are behind
  the failed jobs, and how many variants got the same answer as their base log.

### Security

- Redaction finds a secret that has invisible characters in it, such as a zero-width space. They are
  removed from the log first, like color codes.
- Redaction finds an AWS or Google key with other text right after it, and the password in a URL with
  a digit right before it. Before, a color code between the two could hide either one.
- Redaction finds GitHub's current installation token, `ghs_APPID_JWT`, also the `GITHUB_TOKEN` of
  Actions, as one `github-token`. Before, its prefix stayed, the rest was marked as a JWT, and after
  a name such as `token:` it was counted twice.
- Redaction finds an email address written with `%40`, as in a URL, and one with letters, combining
  accents or digits outside ASCII, such as `josé@example.com` or `max@bücher.de`.
- Redaction hides the value after `::add-mask::`, also in a `set -x` trace and in a step header, as a
  `masked-value`.
- Redaction finds a secret when a JSON encoder wrote the characters around it as `\u003d`, `\u0022`,
  `\u0026`, `\u0027`, `\u003e` or `\/`, and GitHub's current installation token after `%3D`.
- Redaction hides a value on every line once it hid it on one, so `curl -u deploy:value` after
  `REGISTRY_PASSWORD=value` shows nothing of it. This includes a value inside a longer hidden text,
  such as a list, an object or a header. The README lists the values that stay visible.
- Redaction finds where a secret ends when other text follows it in a JSON line: at the next field, as
  in `{"msg":"using token=value","level":"info"}`, or at a written `\n`. So the secret is hidden on the
  other lines too, and the next fields stay visible. The same goes for the lines of a private key that
  is written on one line, as in a service account file.
- Redaction hides a value on every line also when one of them writes it with JSON escapes, such as
  `\u0026` for `&`, and in JSON inside JSON. This includes the lines of a private key. It also finds a
  credential that starts with an escape in a list, as in `{"Authorization":["Bearer \/value"]}`.
- Redaction hides a value on every line also when it ends in a backslash or a colon and other text
  follows its closing quote, as in `{"password":"value:","user":"bob"}`. The next secret of that line
  is hidden too, as in `DB_PASSWORD="value:" API_KEY="#other"`, also after a value with a setting of its
  own, as in `[{"name": "DB_SECRET", "value": "Password=value"}, {"name": "API_KEY", "value": "other"}]`.

### Fixed

- A right answer from the model is no longer refused, and no longer costs a second call, when it
  writes the status, category or confidence with other capitals, such as "High".

## [0.1.0] - 2026-12-17

The first milestone, M1: the log explainer ([spec 001](specs/001-log-explainer/spec.md)).

### Added

- Explain the log of one failed GitHub Actions job: the cause, its category, the next steps and
  the log lines that prove it, as JSON.
- Redact secrets and email addresses before anything reaches the model, with no way to turn it
  off.
- `--preview`, which shows exactly what would be sent to the model, for free.
- An eval set of 32 synthetic logs, with minimum scores, a runner and a grader.

[Unreleased]: https://github.com/Lucas-Lopes-II/multi-agent-incident-triage/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Lucas-Lopes-II/multi-agent-incident-triage/releases/tag/v0.1.0
