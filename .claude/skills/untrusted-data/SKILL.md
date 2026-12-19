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

1. **Redact first. Then cut, page, count, search or cache.** A secret cut in half no longer matches
   its pattern, and the number of matches for a search can reveal a hidden value.
2. Redact names too, not only logs.
3. If redaction fails, return an error and no text. Never fall back to the original.
4. Pick the fields you need from an outside answer. Never pass the whole object on.
5. Compare with a list of what is allowed, not of what is forbidden.
6. Build a path or a URL from our own values, such as the settings' spelling of a repository or a
   checked number. Never build it from the text that came in.
7. An error or a log record holds our own words, codes, sizes and counts. It never holds outside
   text, a URL, a token or what the caller typed, not even at `debug` level.
8. A tool returns outside text, and the model's answer, only under `untrusted`. In a request to a
   model, outside text goes inside our tags, and text that looks like those tags is escaped.
9. The GitHub token goes to one host. The link to a log works as a credential.
10. Everything from outside has a limit: size, lines, line length, time and number of calls.

## Every way out

Look for a planted secret in each one that the change touches: the tool's result, its error, the
records on stderr, the report, the preview, the request to the model and the eval's results file.

## Attacks for a new way in

| Attack                                                              | What must hold                              |
| ------------------------------------------------------------------- | ------------------------------------------- |
| Each kind of secret, in a log line and in a name                    | It is in no way out, and no search finds it |
| A secret across the cut of a long line or at the end of a page      | No part of it comes out                     |
| A secret in JSON, or with color codes or invisible characters in it | Redacted                                    |
| An instruction in a log line, a name or a search text               | It comes back as data, and nothing obeys it |
| A closing `<log>` tag in a log                                      | Escaped in the request to the model         |
| A look-alike repository, extra path parts, `..`, a full URL         | Refused, with no request sent               |
| A wrong type, a negative or a huge number, an empty or a huge text  | Refused, with a fixed message               |
| A huge log, one huge line, an answer that never ends                | Stopped at the limit                        |
| A 4xx, a 5xx and a timeout while a token is in use                  | The error has no token, URL or outside text |

The README lists the known formats that redaction doesn't cover. A secret planted in one of them
comes out, so don't use them to test another part of the code.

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
a log to leak. Take away one of the three, in code. A sentence in the prompt is not a limit.

- The limits (allowed repositories, number of calls, budget) live in the code around the model, not
  in the prompt.
- An action that changes something is a dry run by default, and waits for a person who sees its
  exact arguments.
