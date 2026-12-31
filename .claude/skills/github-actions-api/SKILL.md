---
name: github-actions-api
description: Verified facts about the GitHub Actions REST API, such as failed runs, jobs, job logs, tokens, rate limits and response times. Use before you write, test, review or plan code that reads workflow runs, jobs or logs from GitHub, or a fake GitHub for the tests.
---

# GitHub Actions API: what we verified

Each fact below was checked on a real repository or in GitHub's documentation, on 2026-12-18. Some
of them are not what you would expect. The decisions built on them are in
`specs/002-secure-mcp-tools/plan.md`, under "GitHub". If this file and the plan disagree, stop and
say so.

## Runs and jobs

- The `status` filter of the run list takes one value per request. `failure` and `timed_out` need
  two requests.
- **A job that passes its own `timeout-minutes` ends as `cancelled`, and so does its run.** It is
  not `timed_out`: large public repositories had no run with that status. A step that passes its
  limit ends as `failure`.
- A job asked through another repository gets a 404. The documentation doesn't promise it, so
  compare the repository in the answer too.
- A page has at most 100 items, and a run can have more jobs than that (we saw 129 and 153).
- **The `branch` filter of the run list also returns runs of forks** whose own branch has that name.
  Checked on 2026-12-28: of the latest 100 failed runs on `main`, 23 in `python/cpython` and 47 in
  `rust-lang/rust`, where 5 of the 10 newest were of forks. `facebook/react` had none, unless the
  list was also filtered by `event=pull_request`.
- A run is the repository's own when its `head_repository.id` is its `repository.id`. The first was
  `null` on 5 of those 47, all old `pull_request` runs, probably of deleted forks. It was never
  missing, with the API version that our client sends or the default one (2026-12-28).
- A run carries free text and personal data: `display_title` can be a commit message, and there are
  `actor`, `triggering_actor` and `head_commit`. Read only the fields you need.
- **Never read a run's `name` or a job's `workflow_name` as the name of the workflow.** When a
  workflow sets `run-name`, GitHub puts that text in the run's `name` (equal to `display_title`),
  and the job's `workflow_name` copies it. Checked on 2026-12-20 on six public repositories: three
  held `github.actor` (a login), and one the pull request title or the commit message.
  `GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}` has the clean `name`: read
  `workflow_id` from the run.
- The workflow request took about 0.5 s (0.49 to 0.83 s on eight repositories, 2026-12-20). The
  list `/actions/workflows?per_page=100` is not a source: one large repository has 238 workflows,
  and 9 of its 10 latest failed runs used one that was not on the first page.
- The workflow request answered 200 with a name for all 91 workflows asked on 12 public
  repositories (2026-12-20), including two with the state `deleted` and the built-in ones, whose
  path starts with `dynamic/` (Dependabot, for example).
- **A run of a workflow that the organization requires has no workflow name to read.** Checked on
  2026-12-20 with read-only `gh api`: its `workflow_url` has `/required_workflows/` in it, the
  request to `/actions/workflows/{id}` answers 404, and the request to its `workflow_url`
  answers 422. It was 6 of the 10 newest failed runs of elastic/elasticsearch and 7 of 10 of
  googleapis/google-cloud-python. The 91 workflows above had none of this kind.

## Logs

- `GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs` answers 302, with a link to another host
  that lasts one minute. **The link works as a credential.** Never print, log or return it, and never
  send the token to that host.
- **An expired log answers 410 Gone to the first request**, the one to the API, not to the second
  host. Checked on 2026-12-19, with `gh api`, on an old job of two public repositories (`cli/cli`
  and `actions/runner`, runs of 2026-06-02). A job that doesn't exist gets a 404 (same date).
- **A finished job that never ran has a job but no log: the log request answers 404.** Checked on
  2026-12-19, with read-only requests, on seven jobs in `cli/cli`, `facebook/react`,
  `microsoft/vscode` and `vercel/next.js`: three skipped, three cancelled with no steps and one
  success with no steps. So a 404 on the log, after the job was read, is not "job not found".
- A log needs a token even in a public repository. Without one, the answer is 403.
- Every line starts with a timestamp of about 29 characters.

## Tokens

- The `X-OAuth-Scopes` header lists the scopes of a classic token. A fine-grained token gets no
  such header (see below).
- `GET /rate_limit` answers with `X-OAuth-Scopes` for a token that has scopes, for example
  `gist, read:org, repo`: separated by a comma and a space. It answers 401 for a made-up token, and
  200 with no `X-OAuth-Scopes` header when no token is sent. (Checked on 2026-12-19.)
- `GET /rate_limit` doesn't use up GitHub's primary limit: asking twice in a row didn't change
  `x-ratelimit-used`. It can count against the secondary limit (docs.github.com, "Rate limits for
  the REST API", read on 2026-12-19). Its body has only the limits, with no personal data, unlike
  `/user`. (Checked on 2026-12-19.)
- For a fine-grained token with read access to Actions and Metadata on one repository,
  `GET /rate_limit` answers 200 with `x-ratelimit-limit: 5000` and no `X-OAuth-Scopes` header, so
  the server accepts the token we recommend. GitHub's public documentation doesn't say so.
  (Checked by the maintainer on 2026-12-21.)
- For a private repository, a classic token needs `repo`, which can also write. `public_repo` can
  write too.

## Limits and errors

- A rate limit answers 403 **or** 429. With `x-ratelimit-remaining: 0`, wait until
  `x-ratelimit-reset`, in UTC epoch seconds. With `retry-after`, wait that many seconds.
- A secondary rate limit also answers 403 or 429. With `retry-after`, wait that many seconds.
  Without it, and with `x-ratelimit-remaining: 0`, wait until `x-ratelimit-reset`. Otherwise wait at
  least one minute. (docs.github.com, "Rate limits for the REST API", read on 2026-12-18.)
- Several requests with invalid credentials in a short time make GitHub reject all authentication
  attempts for that user for a while, even with valid credentials, with a 403. So a 403 with no
  rate limit header can still be temporary. (docs.github.com, "Authenticating to the REST API",
  read on 2026-12-18.)
- A renamed repository answers its old name with a 301.
- The newest API version is `2026-03-10`. Without the `X-GitHub-Api-Version` header, GitHub uses
  `2022-11-28`.

## Time

Listing jobs is slow. Small pages are faster, and the time varies between repositories:

| Request, with a token                | Time        |
| ------------------------------------ | ----------- |
| 1 job                                | about 0.6 s |
| 5 jobs                               | about 1.2 s |
| 18 jobs (this repository)            | about 3 s   |
| 100 jobs in one page                 | 3 to 4 s    |
| 100 jobs in 4 pages at the same time | about 1.2 s |

`readFailedRuns` on public repositories, read-only, about one run each (2026-12-20). Through the
`gh` command, which adds a little time to each request: `nodejs/node`, 1 to 10 jobs, 18 requests,
1.8 s; `pytorch/pytorch`, 4 to 148 jobs, 23 requests, 4.0 s; `python/cpython`, 2 to 52 jobs, 20
requests, 6.2 s. With direct requests: `vercel/next.js`, 1 to 81 jobs, 33 requests, 7.5 s (the
lists 1.1 s, the slowest first page of jobs 2.6 s, the slowest later page 3.8 s, one step after
the other). So repositories with large runs can pass the 5 s that NFR-001 gives to runs of up to 25 jobs, and can come near its 10 s for larger ones.

On a branch, `readFailedRuns` asks for lists of 100 runs with `exclude_pull_requests=true`: 1.2 to
1.4 MB each on three repositories, not 1.7 to 2.6, with the same runs and `head_repository`, null too.
The whole call, through `gh`, on 2026-12-28: `vercel/next.js`, 7.7 to 8.6 s in six tries, and 8.6 to
9.2 s without the parameter; `nodejs/node`, 2.2 and 2.7 s in two, and 2.8 and 3.1 s without it.

**Always measure with a token.** Without one, the same requests took 0.12 s, probably from a cache,
and that wrong number reached a plan once.

## Check a new fact

- Use `gh api`, with read requests only. Print only the fields you need: never a token, the
  `Location` header, or a real log.
- Real logs never enter the repository, not even as a test case.
- Add the fact here, with its date, in the same pull request that needs it.
