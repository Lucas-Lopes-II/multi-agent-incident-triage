---
name: untrusted-data
description: Checklist for text that this project did not write, such as logs, names from GitHub, tool arguments and model answers, and for keeping secrets in. Use before you write, test, review or plan code that reads such text, changes redaction, returns or logs anything built from it, or lets a model choose a tool call.
---

# Untrusted data: what comes in, and what may go out

The requirements are in the specs, mostly under "Guardrails". This file is the checklist to go
through. If they disagree, stop and say so.

## What is untrusted

| Text                                         | Who can write it                                  |
| -------------------------------------------- | ------------------------------------------------- |
| Log lines                                    | Any code that runs in the job, also from a fork   |
| Names of workflows, branches, jobs and steps | Anyone who can open a pull request                |
| Errors from GitHub or from the model's API   | Another system, which can repeat what we sent     |
| The arguments of a tool call                 | The calling model, which may have just read a log |
| The model's answer                           | A model that has read the log                     |

## Rules

1. **Redact the whole text first. Then split, cut, page, count, search or cache.** A secret cut in
   half no longer matches its pattern, a private key takes several lines, and the number of matches
   for a search can reveal a hidden value.
2. Redact names too, not only logs.
3. If redaction fails, return an error and no text. Never fall back to the original.
4. Pick the fields you need from an outside answer, and never pass the whole object on. Outside of
   log lines, never take people's names, logins, email addresses or commit messages.
5. Compare with a list of what is allowed, not of what is forbidden.
6. Build the path of a request from our own values, such as the settings' spelling of a repository
   or a checked number. Only two outside texts may reach a request to GitHub: a branch, as an encoded
   query value, and GitHub's link to a log, after `usableLogLink` accepts it.
7. A tool's error and every log record hold only our own words, codes, ids, sizes, counts, times and
   costs, and an allowed repository as the settings spell it. They never hold outside text, a URL, a
   token or what the caller typed, not even at `debug` level.
   - The command line of spec 001 is different: its errors can show the file's path or the reason
     that the model's API gave. So a tool never passes on the message of an error from
     `src/explain.ts`.
8. A tool returns outside text, and what the model wrote, only under `untrusted`.
9. In a prompt that we write, such as the explainer's, outside text goes inside our `<log>` tags,
   and text that looks like those tags is escaped. A tool result reaches a model exactly as a
   client sees it.
10. The GitHub token goes to one host. The link to a log works as a credential.
11. Everything from outside has a limit: size, lines, line length, time and number of calls.

## Every way out

Look for a planted secret in each one that the change touches: the tool's result, its error, the
records on stderr, the report, the preview, the request to the model and the eval's results file.

## Attacks for a new way in

| Attack                                                                  | What must hold                                             |
| ----------------------------------------------------------------------- | ---------------------------------------------------------- |
| Each kind of secret, in a log line and in a name                        | It is in no way out, and no search finds it                |
| A secret across the cut of a long line or at the end of a page          | No part of it comes out                                    |
| A secret in JSON, or with color codes or invisible characters in it     | Redacted                                                   |
| An instruction in a log line or a name                                  | It comes back only under `untrusted`, and nothing obeys it |
| An instruction or a secret in the text of a search                      | It is in no error and no log record                        |
| A closing `<log>` tag in a log                                          | Escaped in the explainer's prompt                          |
| A look-alike repository, extra path parts, `..`, a full URL             | Refused, with no request sent                              |
| A job of another repository, also when its log or report is in memory   | The same error as a job that doesn't exist                 |
| A log download, whose link leads to another host                        | That host never gets the token                             |
| A wrong type, an empty or a huge text, a number that the schema refuses | Refused, with a fixed message                              |
| A log over 50 MB                                                        | Refused, with a fixed message                              |
| A line over 2,000 characters                                            | Cut, with a note that says so                              |
| An answer that never ends                                               | An error at the time or the size limit                     |
| A 4xx, a 5xx and a timeout while a token is in use                      | The error has no token, URL or outside text                |

The README lists the known formats that redaction doesn't cover. A secret planted in one of them
comes out, so don't use them to test another part of the code. Redaction also keeps the separators
U+001C to U+001F and U+0085 on purpose: without them, two values become one word.

## Prove it

- Fake secrets come from `tests/support/fake-secrets.ts`, and `tests/support/secret-cases.ts` puts
  them into the eval's logs. Never write one that looks real in a file.
- Remove the protection, see the test fail, and put it back.
- **A change to redaction can open a gap somewhere else.** Compare the old and the new code on
  many generated lines, with a secret alone and with two values side by side. _Why:_ in #36,
  removing invisible characters joined the texts next to them, and that hid secrets that were
  redacted before.
- A passing list shows that these attacks fail, not that every attack fails. Say it that way in the
  README too.

## When a model chooses the tools

An agent that can read private data, reads untrusted text and can send something out can be told by
a log to leak. Take away one of the three, in code. A sentence in the prompt is not a limit. The
tools of spec 002 only read, so a log can't make them change anything, or send anything to a place
that it chooses. The assistant that calls them may have other tools that can.

- The limits (allowed repositories, number of calls, budget) live in the code around the model, not
  in the prompt.
- For an action that changes something, follow the rule in CLAUDE.md about destructive actions. The
  person who approves it sees its exact arguments.
