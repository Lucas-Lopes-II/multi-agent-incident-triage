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

// The end of a value: closing quotes and brackets, then a space, the end of the log or the next
// field. A lone comma is not an end, because a password can hold one.
const VALUE_END = String.raw`(?:\\+n|[\\"'\])}]){0,8}(?:[,;]?(?:\s|$)|,\\*["']|&)`;

// A marker that is the whole value, or a URL's password with the host after "@". One with other
// text after it may have the rest of a secret there.
const NOT_ONLY_A_MARKER = String.raw`(?!\\*["']?\[REDACTED:[a-z-]+\](?:@|${VALUE_END}))`;

const SECRET_NAME = [
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'secret',
  'token',
  'credentials?',
  '(?:api|access|private|encryption|account|signing|master)[_-]?key',
  // "pass" only as a word of its own (DB_PASS, dbPass), not in "passed" or "bypass".
  '(?<=[_.-])pass(?![a-z0-9])',
  '(?-i:(?<=[a-z0-9])Pass(?![a-z]))',
].join('|');

// Names that end like these hold a path, a name or a setting, not a secret: TOKEN_FILE,
// SECRET_NAME, --api-key-path, --password-stdin.
const NOT_A_SETTING = String.raw`(?<![_.-](?:file|path|dir|url|uri|name|id|type|length|ttl|header|count|stdin))`;

// A name with a secret word in it. The lookahead finds the word once. Open-ended parts on both
// sides of it would instead try every split of a long name, in time that grows with its square.
const NAME_WITH_SECRET = String.raw`(?=[A-Za-z0-9_.-]*?(?:${SECRET_NAME}))[A-Za-z0-9_.-]+${NOT_A_SETTING}`;

// src/auth/token.ts:12 is a place in a file, and often the best clue in the log.
const NOT_A_FILE_LINE = String.raw`(?![A-Za-z0-9_.-]*\.(?:[cm]?[jt]sx?|go|py|rb|java|kts?|cs|php|rs|c|h|cc|cpp|hpp|swift|scala|sh|ya?ml|json|toml|tf|vue|svelte|dart|exs?|sql|s?css|html|xml):\d+(?:[:,)\s]|$))`;

// PWD is also the shell's current folder.
const NOT_A_FOLDER = String.raw`(?!(?:OLD)?PWD[ \t]*[:=][ \t]*["']?(?:[\/~]|[a-z]:[\\\/]))`;

// Values that say a secret is missing, masked or only typed, not the secret itself. The model
// must see them: "DB_PASSWORD: undefined" is often the cause of a failure.
const NOT_A_VALUE = String.raw`(?!(?:undefined|null|none|nil|true|false|string|number|boolean|\*+|\\*"\\*"|\\*'\\*')${VALUE_END})`;

// The name of a secret variable, as in "Missing required secret: NPM_TOKEN". It needs a word and
// an underscore before the secret word, so a real password is very unlikely to look like it.
const NOT_A_SECRET_VARIABLE_NAME = String.raw`(?!["']?(?-i:(?:[A-Z][A-Z0-9]{0,30}_){1,8}(?:PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|SECRET|TOKEN|KEY|CREDENTIALS?)(?:_[A-Z0-9]{1,30}){0,8})\.?${VALUE_END})`;

// A quoted value ends at the same kind of quote that opened it, \" included, or at the end of the
// line when the quote never closes. An unquoted one ends at the next space, unless it opens a
// bracket or names another value, as in credentials: {"api_key": "…"}: then the secret is further
// on, and the rest of the line goes too.
const VALUE =
  String.raw`(?:(?<quote>\\*["'])(?:[^\r\n]*?(?<!\\)\k<quote>|[^\r\n]*)` +
  String.raw`|(?:[{[(]|\S*[:=>{[(](?=[ \t])|\S+(?=[ \t]+[:=]))[^\r\n]*|\S+)`;

const SECRET_VALUE = String.raw`(?<secret>${NOT_ONLY_A_MARKER}${NOT_A_VALUE}${NOT_A_SECRET_VARIABLE_NAME}${VALUE})`;

// "Bearer" and the like stay visible, and only the credential after them is replaced.
const AUTH_SCHEME = '(?:bearer|basic|token|digest)';
const AUTH_NAME = String.raw`\b(?:proxy-)?authorization`;
const AUTH_SECRET_START = String.raw`(?:${AUTH_SCHEME}[ \t]+){0,3}(?=\S)${NOT_ONLY_A_MARKER}(?!${AUTH_SCHEME}(?:[ \t\r\n\\"'\]]|$))`;

// A URL's port, not a password: http://localhost:4873/@types/node.
const NOT_A_PORT = String.raw`(?!\d{1,5}[\/?#])`;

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
  // A credential can have several parts, so everything up to the end of the header is replaced:
  // the closing quote, or the end of the line. One pattern per place where the quote can open.
  {
    kind: 'authorization-header',
    // "Authorization": "Bearer …" and "Authorization":["Bearer …"]
    regex: new RegExp(
      String.raw`${AUTH_NAME}(?:\\*["'])?[ \t]*[:=]+>?[ \t]*(?:\[[ \t]*)?(?<quote>\\*["'])${AUTH_SECRET_START}` +
        String.raw`(?<secret>[^\r\n]+?(?=(?<!\\)\k<quote>)|[^\r\n]+)`,
      'gi',
    ),
  },
  {
    kind: 'authorization-header',
    // curl -H "Authorization: Bearer …"
    regex: new RegExp(
      String.raw`(?<!\\)(?<quote>\\*["'])${AUTH_NAME}[ \t]*[:=]+[ \t]*${AUTH_SECRET_START}` +
        String.raw`(?<secret>[^\r\n]+?(?=(?<!\\)\k<quote>)|[^\r\n]+)`,
      'gi',
    ),
  },
  {
    kind: 'authorization-header',
    // Authorization: Bearer …, and Go's map[Authorization:[Bearer …]]
    regex: new RegExp(
      String.raw`${AUTH_NAME}(?:\\*["'])?[ \t]*[:=]+>?[ \t]*(?:\[[ \t]*)?(?!\\*["'])${AUTH_SECRET_START}(?<secret>[^\r\n]+)`,
      'gi',
    ),
  },
  {
    kind: 'url-password',
    // scheme://user:password@host, where the user may be empty (redis://:password@host). The
    // search finds "://" first and only then checks the scheme behind it. Starting from the
    // scheme instead, a long word like a.a.a.… would be scanned again from every letter in it.
    // The scheme may hold "_", which URLs don't allow but SQLAlchemy uses: oracle+cx_oracle://.
    // The password ends at the last "@" before a space or the next "://", since people forget to
    // escape "@" and "/". Stopping at "://" also keeps many URLs in one word from being rescanned.
    regex: new RegExp(
      String.raw`:\/\/(?<=\b[a-z][a-z0-9+._-]*:\/\/)[^\s:@\/]*:${NOT_A_PORT}` +
        String.raw`(?<secret>${NOT_A_MARKER}(?!@)[^\s:]*(?::(?!\/\/)[^\s:]*)*)@`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // NAME=value, NAME: value, "name": "value", "name" => "value" and --name=value.
    regex: new RegExp(
      String.raw`(?<![A-Za-z0-9_.-])${NOT_A_FILE_LINE}${NOT_A_FOLDER}${NAME_WITH_SECRET}` +
        String.raw`(?:\\*["'])?[ \t]*[:=]+>?[ \t]*(?![:=>\s])${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // --name value. What starts with "-" is the next flag, and "|", "<", ">" or "&" is the shell's.
    regex: new RegExp(
      String.raw`(?<![A-Za-z0-9_.-])(?=--)${NAME_WITH_SECRET}[ \t]+(?![-|<>&\s])${SECRET_VALUE}`,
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
