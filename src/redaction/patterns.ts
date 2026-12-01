export type SecretKind =
  | 'private-key'
  | 'github-token'
  | 'aws-access-key'
  | 'google-api-key'
  | 'jwt'
  | 'authorization-header'
  | 'url-password'
  | 'secret-variable'
  | 'email';

export type SecretPattern = {
  kind: SecretKind;
  /**
   * What to find. When the secret is only recognizable by its context (a header name, a
   * variable name), a named group `secret` marks the part to replace, and the rest stays.
   */
  regex: RegExp;
};

// Already-redacted text, so a later pattern doesn't redact a marker again and count it twice.
const NOT_A_MARKER = String.raw`(?!["']?\[REDACTED:)`;

const SECRET_NAME = String.raw`(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)`;

// Names that end like these hold a path, a name or a setting, not a secret: TOKEN_FILE,
// SECRET_NAME, --api-key-path.
const NOT_A_SETTING = String.raw`(?<![_.-](?:file|path|dir|url|uri|name|id|type|length|ttl|header|count))`;

// Values that say a secret is missing, masked or only typed, not the secret itself. The model
// must see them: "DB_PASSWORD: undefined" is often the cause of a failure.
const NOT_A_VALUE = String.raw`(?!(?:undefined|null|none|nil|true|false|string|number|boolean|\*+|""|'')(?![^\s"',;]))`;

// At least `min` characters from `chars`, as {min} then *, never {min,}: V8 runs out of
// backtracking stack when a {min,} repeat runs over a few megabytes, and redaction fails.
function atLeast(min: number, chars: string): string {
  return `${chars}{${String(min)}}${chars}*`;
}

// The order matters. Private keys come first, because they span lines and their body must not
// be matched piece by piece. Secrets with a known format come next, so they keep their specific
// kind. Secrets found by their context come last, and skip anything already redacted.
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: 'private-key',
    // A key that is cut off is redacted to the end of the log: losing some log beats leaking a key.
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  {
    kind: 'github-token',
    // Classic tokens (ghp_, gho_, ghu_, ghs_, ghr_) and fine-grained ones (github_pat_).
    regex: new RegExp(
      String.raw`\b(?:gh[pousr]_${atLeast(36, '[A-Za-z0-9]')}|github_pat_${atLeast(22, '[A-Za-z0-9_]')})\b`,
      'g',
    ),
  },
  {
    kind: 'aws-access-key',
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
  },
  {
    kind: 'google-api-key',
    // The key can end with "-", where \b does not work, so a lookahead closes it instead.
    regex: /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: 'jwt',
    // Header and payload are base64url JSON, so both start with "eyJ" ('{"'). Only the first
    // "eyJ" of a word can start a token: a later one ends where the first does, with a shorter
    // header, so it fails whenever the first fails. The lookbehind skips the later ones, so a
    // long word like eyJ-eyJ-… is not scanned again from each one.
    regex: new RegExp(
      String.raw`\beyJ(?<!\beyJ[A-Za-z0-9_-]*?eyJ)${atLeast(8, '[A-Za-z0-9_-]')}\.eyJ${atLeast(8, '[A-Za-z0-9_-]')}\.[A-Za-z0-9_-]*`,
      'g',
    ),
  },
  {
    kind: 'authorization-header',
    // Keeps the scheme ("Bearer", "Basic", "token") and replaces only the credential after it.
    regex: new RegExp(
      String.raw`\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token|digest)\s+)?` +
        String.raw`(?<secret>${NOT_A_MARKER}(?!(?:bearer|basic|token|digest)\b)[^\s"',;]+)`,
      'gi',
    ),
  },
  {
    kind: 'url-password',
    // scheme://user:password@host, where the user may be empty (redis://:password@host). The
    // search finds "://" first and only then checks the scheme behind it. Starting from the
    // scheme instead, a long word like a.a.a.… would be scanned again from every letter in it.
    // The scheme may hold "_", which URLs don't allow but SQLAlchemy uses: oracle+cx_oracle://.
    regex: new RegExp(
      String.raw`:\/\/(?<=\b[a-z][a-z0-9+._-]*:\/\/)[^\s:@\/]*:(?<secret>${NOT_A_MARKER}[^\s@\/]+)@`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // NAME=value, NAME: value, "name": "value" and --name=value. A quoted value is replaced up
    // to its closing quote, so a secret with spaces in it doesn't leak its second half. The
    // lookahead finds the secret word in the name once. Open-ended parts on both sides of it
    // would instead try every split of a long name, in time that grows with its square.
    regex: new RegExp(
      String.raw`(?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*?${SECRET_NAME})[A-Za-z0-9_.-]+${NOT_A_SETTING}["']?\s*[:=]\s*` +
        String.raw`(?<secret>${NOT_A_MARKER}${NOT_A_VALUE}(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;]+))`,
      'gi',
    ),
  },
  {
    kind: 'email',
    // "git@" is the user of every SSH remote (git@github.com), not a person.
    regex:
      /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
  },
];
