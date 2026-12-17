# Security policy

This project reads CI logs, which often hold secrets, and sends them to a model after
redaction. A bug that leaks a secret, or lets a log steer the model, is a security issue.

## Reporting a vulnerability

Please don't open a public issue. Use GitHub's private reporting instead: open the
**Security** tab of this repository and choose **Report a vulnerability**.

Include the smallest log that shows the problem, with fake values in place of any real secret,
and what you expected to happen. This is a personal project, so replies are best effort,
usually within a week.

## What counts

- A secret that redaction misses and that reaches the model, the report or the program's own
  logs.
- A log that makes the report follow hidden instructions.
- A report that contains a value that was redacted.

The README lists [known formats that redaction does not cover](README.md#security-and-limitations).
Those are known limits, not new reports, but a fix for one is welcome.

## Supported versions

Only the latest version on `main` gets fixes.
