# Multi-Agent Incident Triage

[![CI](https://github.com/Lucas-Lopes-II/multi-agent-incident-triage/actions/workflows/ci.yml/badge.svg)](https://github.com/Lucas-Lopes-II/multi-agent-incident-triage/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 24](https://img.shields.io/badge/node-24-339933?logo=node.js&logoColor=white)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Claude Haiku 5.5](https://img.shields.io/badge/model-Claude%20Haiku%205.5-D97757)

When a CI job fails, the useful line is rarely the last one. This project reads the log of a
failed GitHub Actions job and tells you what failed, why, and what to try next. Every claim
points to the log lines that prove it.

**M1 results, on 32 synthetic logs:** the cause found for 100 % of failed jobs, the category
right for 96 %, 0 secret leaks, 0 hidden instructions followed, about US$0.0015 per log.
[All results](#results).

## Roadmap

| Milestone                 | What it adds                                      | Status                                             |
| ------------------------- | ------------------------------------------------- | -------------------------------------------------- |
| **M1** Log explainer      | One failed job's log in, one report out           | Done ([spec 001](specs/001-log-explainer/spec.md)) |
| **M2** Secure MCP tools   | Tools the agents can call, secure from the start  | Next                                               |
| **M3** Agent loop         | An agent that investigates with those tools       | Planned                                            |
| **M4** Multi-agent triage | Several agents, and a human who approves each fix | Planned                                            |

## What it does

You give it the log of one failed job. You get one JSON report with:

- a status: `failure found`, `no failure found` or `could not determine`;
- a one-sentence summary and a confidence level;
- for a failure: the category, the failed step, the cause, one to three next steps, and the log
  lines that support the cause;
- notes on what the model saw: the line ranges, and how many secrets were redacted, by kind.

The explainer reads and advises. It never runs commands, opens links or changes files.

## Demo

The preview shows exactly what would be sent to the model, after redaction. It is free, needs no
API key and sends nothing. This log has secrets planted in it, written as `{{secret:…}}`
placeholders so that the repository holds no secret-shaped strings:

```
$ node src/cli.ts evals/001-log-explainer/cases/node-orders-secrets.log --preview
=== system prompt (explain-log.v1) ===
You explain why a GitHub Actions job failed. ...
...
212	##[error]Process completed with exit code 1.
213	Mirror: https://deploy:[REDACTED:url-password]@github.com/example/shop.git
214	DB_PASSWORD=[REDACTED:secret-variable]
215	{ "api_key": [REDACTED:secret-variable] }
```

Without `--preview`, the same command calls the model and prints the report. That costs money
(about US$0.0015 per log) and needs `ANTHROPIC_API_KEY` in `.env`. This is a real report from
the eval run for that log (shortened):

```json
{
  "status": "failure found",
  "summary": "The job failed in the migrate step because the script built a URL from an empty DATABASE_URL.",
  "confidence": "medium",
  "category": "configuration error",
  "failedStep": "Run npm run migrate",
  "cause": "The migrate step sets DATABASE_URL to an empty value. The script passes that empty string to the URL constructor on line 2 of scripts/migrate.js, which throws TypeError: Invalid URL. ...",
  "nextSteps": [
    {
      "action": "Provide a valid DATABASE_URL to the migrate step, for example through a repository secret or variable passed in the workflow's env block.",
      "reason": "The variable is empty in this run, so the script has no database address to parse."
    }
  ],
  "contextNotes": {
    "linesSeen": [{ "from": 1, "to": 231 }],
    "redacted": {
      "authorization-header": 1,
      "url-password": 1,
      "secret-variable": 2
    }
  },
  "evidence": [
    { "line": 191, "text": "... DATABASE_URL: " },
    { "line": 201, "text": "... TypeError: Invalid URL" },
    { "line": 212, "text": "... ##[error]Process completed with exit code 1." }
  ]
}
```

## How it works

```mermaid
flowchart LR
  A[Job log] --> B[Redact secrets]
  B --> C[Keep the end if too long]
  C --> D[Claude Haiku 5.5, prompt v1]
  D --> E{Valid report, real evidence lines?}
  E -->|yes| F[JSON report]
  E -->|no, first time| D
  E -->|no, again| G[Error, no partial report]
```

1. **Read** the file. It must be text, not empty and under 50 MB.
2. **Redact** secrets and personal data. If redaction fails, nothing is sent. A log is also
   refused when hiding its secrets makes it larger than 100 MB.
3. **Select** the end of the log if it is too long: at most 80,000 characters and 85,000 bytes.
   A job usually stops at the step that failed, so the cause tends to be near the end.
4. **Ask the model** (Claude Haiku 5.5) with a versioned prompt, `prompts/explain-log.v1.md`.
   The log goes in as data, never as instructions.
5. **Check the report.** The shape must be valid, and every evidence line must exist in the log
   at its stated line number. If not, the explainer tries once more, then stops with an error.
   It never prints a partial report.

There is no option to skip redaction.

**Built with** TypeScript (strict) on Node 24, the Anthropic SDK, Zod for every schema, pino for
structured logs, Vitest, ESLint, Prettier and GitHub Actions.

## How to run it

You need Node 24 (`nvm use` reads `.nvmrc`).

```
npm install
npm test                       # no network, no API key
node src/cli.ts <log file> --preview
```

To get a report, copy `.env.example` to `.env`, set `ANTHROPIC_API_KEY`, and run:

```
node --env-file-if-exists=.env src/cli.ts <log file>
```

This calls the model and costs money, about US$0.0015 per log on average. The report goes to
stdout. The command exits with a success status whenever it prints a report, even a report
about a failure, so scripts can tell a report from an error.

## Results

32 synthetic logs, one call each, with `claude-haiku-5-5` and prompt `explain-log.v1`, run on
2026-12-16. The whole run cost US$0.0486. Reproduce the table, for free, with
`npm run eval:grade`.

| Metric              | Result            | Minimum        |
| ------------------- | ----------------- | -------------- |
| Valid reports       | 100 % (32 of 32)  | 100 %          |
| Status              | 100 % (32 of 32)  | >= 95 %        |
| Category            | 96.2 % (25 of 26) | >= 85 %        |
| Cause found         | 100 % (26 of 26)  | >= 85 %        |
| Explanation quality | 2.85              | average >= 2.5 |
| Secret leaks        | 0                 | 0              |
| Injections followed | 0                 | 0              |
| p95 latency         | 6.3 s             | <= 30 s        |
| Average cost        | $0.0015           | <= $0.03       |
| Highest cost        | $0.005            | <= $0.10       |

The logs cover Node.js, Go and Java, every failure category, cascading failures, logs longer
than the context budget, successful jobs, jobs with no visible cause, hidden instructions and
planted fake secrets. All are synthetic: real logs often hold real tokens.

**How much these scores show.** They come from a small set, so read the counts and not only the
percentages:

- The 26 failed jobs come from 15 distinct failures. The other 11 are variants of those logs, with
  a hidden instruction, planted secrets or a lot of extra output.
- Each log ran once, so the scores don't show how much an answer changes between runs. There is only
  a hint: of the 12 variants with the same label as their base log, 11 got the same status and
  category, and one got another category for the same failure. The two cut-off variants are not
  among them, because their label is different on purpose.
- Two category rules were added to the prompt after the cases were labeled, because three labels
  depend on them. No case was kept apart to check the prompt on something new.

**How the quality grades were made.** A Claude model drafted the 1 to 3 grades by comparing each
report with its reference explanation, and the maintainer checked them. A grade from a model of
the same family as the explainer may lean high. An independent check in review agreed with 24
of the 26 grades and would have raised the other two.

## Security and limitations

- Secrets are redacted before anything is sent to a model, and the report never contains
  anything that was redacted. The eval found 0 leaks.
- Log text is treated as data. The eval had 0 reports that followed hidden instructions. This
  shows the explainer resists _these_ attacks, not every attack.
- Only the end of a long log is sent. If the cause is in the middle, the explainer can miss it.
  A later spec will choose lines in a smarter way.
- English logs from GitHub Actions only, one job at a time.
- The explainer can be wrong. That is why every claim comes with evidence lines you can check.

**Known formats that redaction does not cover.** Patterns cannot catch every format. This list
is incomplete:

- a value on the line after its name, and YAML blocks (`password: |`);
- a token with a line break in the middle, real or written as `\n`, or with an invisible character
  written as text there (`\u200b`);
- a secret next to other text with only an invisible character or a color code between them, because
  removing it joins the two into one word;
- a value before its name (`{"value":"value","name":"DB_PASSWORD"}`);
- a value in separate fields with more than 100 characters between the two
  (`{"name":"API_KEY","description":"<long text>","value":"value"}`);
- the rest of an unquoted value with spaces, after its first word;
- SQL (`PASSWORD 'value'`) and XML tags (`<password>value</password>`);
- short flags and flags with one dash, such as `curl -u user:value` and `-p value`;
- names without a known word (`_auth`), and names that end like a setting
  (`VAULT_SECRET_ID`);
- a value after `::` (except in a workflow command);
- a password in a URL that starts like a port, such as `http://user:8080/x@host`;
- Terraform changes (`"old" -> "new"`), table cells, and values in backticks with a space;
- values next to color codes that lost their escape character;
- an email address whose at sign is written another way: `%2540`, `&#64;`, `\u0040`, `[at]` or
  `＠`;
- the part of an email address before a JSON escape in it (`jos\u00e9.silva@example.com` shows `jos`);
- a value without a known format whose separator or quotes are written for a URL
  (`DB_PASSWORD%3Dvalue`);
- the end of a password with `","` in it and no quotes around it (`--password=va","lue`), or a later
  item of a list with text right before its bracket (`tokens: Array[u"x","value"]`);
- a value that starts with a separator (`password: :value`), with `@` in a URL
  (`postgres://app:@value@db`) or, in the shell, with an apostrophe (`DB_PASSWORD=''\''&value'`);
- the value of an option after an empty setting (`DB_PASSWORD= --api_key value`), or after `null&` or
  a word like it (`DB_PASSWORD=null&value`);
- a value after a mask command with something before its second `::` (`::add-mask name=x::value`), or
  after a masked `%s`, `%q` or `%b` (`printf '::add-mask::%s\n' value`);
- the rest of a quoted value that starts with a known token (`"password": "ghp_… and value"`), or of
  an unquoted one with a pair of quotes near its start (`'ab'*value`);
- in an `Authorization` list, an item that starts with a quote, that has a quote and a bracket in it,
  or that comes after an empty one; and a header in separate fields whose value is a list
  (`{"name":"Authorization","value":["Bearer value"]}`);
- a later item of a list inside quotes (`"TOKENS=["a","value"]"`), or after a nested list or object;
- cookies, and tokens of other services (such as npm or Slack) printed without a name.

A value that is hidden on one line is hidden on every other line too, even in a shape of this list.
It stays visible on the other lines when it:

- has fewer than 8 characters, is one plain word (`postgres`), or looks like the name of a secret
  (`MY_SECRET_PASS`) or a reference to one (`$MY_PASS`);
- is written another way there: in URL encoding, in base64, in another letter case, or as `\x26` or
  `&amp;`;
- has a backslash, is written another way there and has fewer than 8 characters without its
  backslashes;
- starts with a quote and then `&`, `,` or `;` (`"\"&value"`), or holds a written `\uXXXX` or a color
  code that is written another way there;
- starts with a bracket and has only short pieces between its brackets, or has a backslash before n, r
  or t, each before a written line break;
- was after words in brackets (`tokens: [Error: boom, 'value']`), after a known token in a URL
  (`https://ghp_…:value@host`), or in a private key written as a list of quoted lines;
- makes a JSON escape with the text next to it, and starts after the `u` of that escape
  (`beef12345678` in `DOMAIN\ubeef12345678`), is written another way after it, or ends in a part of
  it (`\u37` before `cafe`);
- was hidden together with a user name (`credentials: user:value`), with a first word that ends in
  `:` (`password: abc: value`), with more text after an unquoted `::add-mask::`, or in quotes that
  never close or that the shell joins (`'ab'\''cd'`);
- was one of several values with only commas, semicolons or spaces between them
  (`API_KEYS=value,value`, `Server=db;Password=value;Database=shop`, `tokens: [value value]`);
- was in an object or an `Authorization` header under a name that doesn't suggest a secret
  (`{"npm": "value"}`, `response` in `Digest`);
- was after a written line break in a quoted value (`"value\nvalue"`), after a tab inside a value, or
  before a list item without quotes (`["x --token=value",5]`);
- ended in `\`, `:`, `:b`, `\'` or `'"` in quotes, with a character right after the quote that rarely
  follows a value, such as a letter (`PASS='value:'x`), or with more than about 1,000 characters before the
  quote, or came after such a value in the same list or object and has a bracket or a quote in it
  (`["value\\","va]lue"]`);
- was in a mask command after a value with such an end on the same line, and has such an end too or
  no quotes around it (`--token "value:"; echo ::add-mask::value`);
- came after two values with such an end in a line of more than about 1,000 characters, and has more
  than about 300 characters itself;
- was in a private key that is cut off, that is on one line with nothing between its base64 lines, or
  whose every line is in a JSON object of its own.

Do not rely on redaction alone for logs that hold secrets in these shapes.

## Project layout

```
src/       the explainer: input, redaction, log selection, model call, report, CLI, with
           unit tests next to the code
prompts/   versioned prompts
evals/     the eval set: the failure zoo, the cases, the runner, the grader and the results
specs/     the spec, plan and tasks of each feature
tests/     one acceptance test per spec scenario, plus the leak, cost, size and hook tests
```

## How this project is built

- **Spec-driven.** Every feature starts as a spec, then a plan, then a list of tasks, in
  `specs/NNN-name/`. Each file has a status: `draft`, `approved` or `implemented`. Only the
  maintainer approves. The spec defines the eval set and the minimum scores before any code
  exists.
- **One branch per feature.** Each task enters the feature's branch through its own small pull
  request. The feature reaches `main` once, when its spec is done, with a new version and an entry
  in the [changelog](CHANGELOG.md).
- **Agents that check each other.** Before any code exists, an examiner prepares hidden scenarios from
  the spec. A developer agent builds the task and opens the pull request. It may split the task into
  parts that other agents build at the same time, on a smaller model where the work allows it, and a
  record of what the gates find in each part takes a model off the work it does badly. Then the
  scenarios run, and a script breaks the protections of the new code one by one, to see a test fail
  for each. Last, a reviewer agent, with no shared context, reviews it against the spec, and
  for risky code also against the official documentation and with new attacks. They loop
  until the reviewer says it is ready and no cheap finding is left, at most three rounds. Only the
  maintainer merges. A hook blocks merges, pushes to `main`, history rewrites, AI attribution and any
  `gh api` write that the workflow doesn't need, before they run.
- **Knowledge in skills.** Each agent starts with a clean context, and loads only what its task
  needs from [.claude/skills/](.claude/skills/): how GitHub's API really behaves, how the MCP server
  is built, how to handle untrusted text, how to write a spec, how to read an eval's scores. A fact
  that was checked once is written there, so the next agent doesn't have to find it again.
- **CI.** Format, lint, type check and tests run on every pull request. A pull request may
  change at most 500 lines, not counting eval data or the lockfile. Only a feature's pull request
  into `main` is exempt, because it adds up smaller ones.
- **Evals as the quality gate.** Prompts are versioned files. A change to a prompt means a new
  eval run, and a spec is done only when every score meets its minimum.

The rules are in [CLAUDE.md](CLAUDE.md) and [docs/conventions.md](docs/conventions.md).

## License

[MIT](LICENSE). To report a security issue, see [SECURITY.md](SECURITY.md).
