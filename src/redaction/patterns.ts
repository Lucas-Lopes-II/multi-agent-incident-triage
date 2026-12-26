export type SecretKind =
  | 'private-key'
  | 'github-token'
  | 'aws-access-key'
  | 'google-api-key'
  | 'jwt'
  | 'masked-value'
  | 'authorization-header'
  | 'url-password'
  | 'secret-variable'
  | 'email';

export type SecretPattern = {
  kind: SecretKind;
  /**
   * What to find, in the text without its JSON escapes (see json-escapes.ts). When the secret is
   * only recognizable by its context (a header name, a variable name), a named group `secret`
   * marks the part to replace, and the rest stays.
   */
  regex: RegExp;
};

// Already-redacted text, so a later pattern doesn't redact a marker again and count it twice.
const NOT_A_MARKER = String.raw`(?!["']?\[REDACTED:)`;

// The end of a value: closing quotes and brackets, also after backslashes, then a space (real, or
// written as \n, \r or \t), the end of the log or the next field. A lone comma is not an end, because
// a password can hold one.
const VALUE_END = String.raw`(?:\\+[nrt]|\\*["'\])}]){0,8}\\*(?:[nrt](?<=\\.)|[,;]?(?:\s|$)|[,;]\\+[nrt]|,\\*["']|&)`;

const AUTH_SCHEME = '(?:bearer|basic|token|digest)';

// A marker that is the whole value, alone or after "Bearer", or a URL's password with the host after
// "@". One with other text after it may have the rest of a secret there.
const NOT_ONLY_A_MARKER = String.raw`(?!b?\\*["']?(?:${AUTH_SCHEME}[ \t]+)?\[REDACTED:[a-z-]+\](?:@|${VALUE_END}))`;

// An escape written as text, such as \n, \t or \u003c. A name can start right after one.
const WRITTEN_ESCAPE = String.raw`\\(?:[nrt]|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})`;
const AFTER_ESCAPE = `(?<=${WRITTEN_ESCAPE})`;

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

// "pass" as the whole name, too. In capitals it needs a quote or "=" after it, because Go reports a
// test as "--- PASS: TestLogin".
const SECRET_NAME_OR_PASS = String.raw`${SECRET_NAME}|(?:(?<![a-z0-9_.-])|${AFTER_ESCAPE})(?-i:[Pp]ass|PASS(?=\\*["']|[ \t]*=))(?![a-z0-9_.-])`;

// Names that end like these hold a path, a name or a setting, not a secret: TOKEN_FILE,
// SECRET_NAME, --api-key-path, --password-stdin.
const NOT_A_SETTING = String.raw`(?<![_.-](?:file|path|dir|url|uri|name|id|type|length|ttl|header|count|stdin))`;

// A name with a secret word in it. The lookahead finds the word once. Open-ended parts on both
// sides of it would instead try every split of a long name, in time that grows with its square.
// The exceptions come after it, so they cost nothing on the many words without a secret word.
function nameWith(secretName: string, exceptions = ''): string {
  return String.raw`(?=[A-Za-z0-9_.-]*?(?:${secretName}))${exceptions}[A-Za-z0-9_.-]+${NOT_A_SETTING}`;
}

// src/auth/token.ts:12 is a place in a file, and often the best clue in the log.
const NOT_A_FILE_LINE = String.raw`(?![A-Za-z0-9_.-]*\.(?:[cm]?[jt]sx?|go|py|rb|java|kts?|cs|php|rs|c|h|cc|cpp|hpp|swift|scala|sh|ya?ml|json|toml|tf|vue|svelte|dart|exs?|sql|s?css|html|xml):\d+(?:[:,)\s]|$))`;

// So is TokenServiceTest.rejectsExpired:42, a Java method and its line. With a secret word in the
// method's name, it could also be a setting such as Config.dbPassword:12345.
const NOT_A_METHOD_LINE =
  String.raw`(?!(?:[a-z0-9_]{1,60}\.){0,20}(?-i:[A-Z])[a-z0-9_]{0,200}\.` +
  String.raw`(?![a-z0-9_]*?(?:${SECRET_NAME}))(?-i:[a-z])[a-z0-9_]{0,200}:\d{1,5}(?:->|[\s),]|$))`;

// "pass: 12, fail: 3" counts tests. It needs another count next to it, since a password can be a
// number too.
const OTHER_COUNT = String.raw`\b(?:fail(?:ed|s|ures?)?|skip(?:ped|s)?|errors?|total|todo|tests)(?:\\*["'])?[ \t]{0,3}[:=][ \t]{0,3}`;
const PASS_COUNT = String.raw`pass(?:\\*["'])?[ \t]{0,3}[:=][ \t]{0,3}\d{1,6}`;
const NOT_A_TEST_COUNT =
  String.raw`(?!${PASS_COUNT}[^a-z0-9\r\n]{1,8}${OTHER_COUNT}\d)` +
  String.raw`(?!(?<=${OTHER_COUNT}\d{1,6}[^a-z0-9\r\n]{1,8})${PASS_COUNT}${VALUE_END})`;

// PWD is also the shell's current folder.
const NOT_A_FOLDER = String.raw`(?!(?:OLD)?PWD[ \t]*[:=][ \t]*(?:\\*["'])?(?:[\/~]|[a-z]:[\\\/]))`;

// Values that say a secret is missing, masked or only typed, not the secret itself. The model
// must see them: "DB_PASSWORD: undefined" is often the cause of a failure.
const NO_VALUE = String.raw`(?:undefined|null|none|nil|true|false|string|number|boolean|\*+|b?\\*"\\*"|b?\\*'\\*')`;
const NOT_A_VALUE = `(?!${NO_VALUE}${VALUE_END})`;

// The name of a missing secret, often the cause of the failure, stays visible when the message
// says that it is missing: "Missing required secret: NPM_TOKEN" or "secret: NPM_TOKEN is not set".
// It has only capitals and underscores, and comes after ": " (or in a list there), never after "=".
// A quoted name needs a message without other quotes before it: {"type":"required","password": "…"}
// is not such a message.
const MISSING = String.raw`(?:missing|required|not[ ]set)\b`;
const VARIABLE_NAME = '(?-i:(?:[A-Z]{1,40}_){1,10}[A-Z]{1,40})';
const NOT_A_MISSING_NAME =
  String.raw`(?!(?<=\b${MISSING}[^\r\n:=]{0,80}:[ ])${VARIABLE_NAME}\.?${VALUE_END})` +
  String.raw`(?!(?<=\b${MISSING}[^\r\n:="']{0,80}:[ ])\\*["']${VARIABLE_NAME}\\*["']\.?${VALUE_END})` +
  String.raw`(?!(?<=:[ ])(?:\\*["'])?${VARIABLE_NAME}(?:\\*["'])?[ ](?:(?:is|was|are)[ ])?${MISSING})`;
const NOT_A_MISSING_NAME_IN_A_LIST = String.raw`(?!(?<=\b${MISSING}[^\r\n:="']{0,80}:[ ][^\r\n:=]{0,400})\\*["']${VARIABLE_NAME}\\*["'])`;

// The quote that closes a value is not an escaped one, nor one right after ": ", which opens another
// value. It has none of these after it:
// - a letter, a digit or another quoted text, which the shell joins to the value, unless it is part
//   of an escape written as text, as in 'value'\nError;
// - ": " and a quote, as in "{"api_key": "…"}", where a name would be taken for the value;
// - the rest of '\'' or '"'"', which is how the shell and Python write a quote inside a value, also
//   when each of their quotes is escaped.
const CLOSING_QUOTE =
  String.raw`(?<!\\|\\'|'\\*"|:[ \t]{0,3}b?)\k<quote>` +
  String.raw`(?!(?!\\*${WRITTEN_ESCAPE})\\*["']?[a-z0-9]|[ \t]*[:=]+>?[ \t]*b?\\*["']|\\+''|\\+\k<quote>\k<quote>(?<=')|\\*"(?:'|\k<quote>(?<='))\\*")`;

// The rest of a value whose quote opened before it, or the rest of the line if it never closes.
const SECRET_TO_CLOSING_QUOTE = String.raw`(?<secret>[^\r\n]+?(?=${CLOSING_QUOTE})|[^\r\n]+)`;

// A quoted value ends at the same kind of quote that opened it, \" included, or at the end of the
// line when the quote never closes. An unquoted one ends at the next space, unless it opens a
// bracket or names another value, as in credentials: {"api_key": "…"}: then the secret is further
// on, and the rest of the line goes too. "Bearer" or "Basic" goes together with the value after it.
// Bash writes a value with a line break as $'…', and Python writes bytes as b'…'.
const VALUE =
  String.raw`(?:(?:bearer|basic)[ \t]+(?![- \t]))?` +
  String.raw`(?:[$b]?(?<quote>\\*["'])(?:[^\r\n]*?${CLOSING_QUOTE}|[^\r\n]*)` +
  String.raw`|(?:[{[(]|\S*[:=>{[(](?=[ \t])|\S+(?=[ \t]+[:=]))[^\r\n]*|\S+)`;

const SECRET_VALUE = String.raw`${NOT_ONLY_A_MARKER}${NOT_A_VALUE}(?<secret>${VALUE})`;

// What comes between a name and its value. "::" is not a separator, because it joins the parts of
// a test's name (test_token.py::test_refresh), except in ::set-output name=token::value.
const SEPARATOR =
  String.raw`(?:(?<=\bname=[A-Za-z0-9_.-]{1,100})::` +
  String.raw`|(?:\\*["'])?[ \t]*(?!::)[:=]+>?[ \t]*(?![:=>\s]))`;

// "Bearer" and the like stay visible, and only the credential after them is replaced.
const AUTH_NAME = '(?:proxy-)?authorization';
const AUTH_SECRET_START = String.raw`(?:${AUTH_SCHEME}[ \t]+){0,3}(?=\S)${NOT_ONLY_A_MARKER}(?!${AUTH_SCHEME}(?:[ \t\r\n\\"'\]]|$))`;

// The web's URLs often have a port and then an "@": http://localhost:4873/@types/node. In other
// URLs, such as postgres://app:12/rest@db, the same shape is more likely a password.
const NOT_A_WEB_PORT = String.raw`(?!(?<=https?:\/\/[^\s:\/]*:)\d{1,5}[\/?#])`;

// In compact JSON, the next field comes right after the port: "redis://localhost:6379","email":…
const NOT_A_PORT_IN_JSON = String.raw`(?!\d{1,5}(?:\/[^\s"'@:]*)?\\*["'][\])}]{0,8},[{[(]{0,8}\\*["'])`;

// The code units of `property` outside ASCII, as the ranges of a class without the u flag, and
// every surrogate, which is half of a character outside the BMP. With the u flag, [\p{L}] matches one
// or two code units, and V8 runs out of backtracking stack when it repeats over a few megabytes of
// text outside Latin-1. A class of single code units repeats without that stack. The ranges hold the
// characters themselves, not escapes: V8 optimizes no pattern over 20 KB, and without that the
// stack runs out on long ASCII words too. A surrogate can also be half of an emoji, which then goes
// into the marker with the address.
function codeUnitsOutsideAscii(property: RegExp): string {
  let ranges = '';
  let start: number | undefined;
  // 0x10000 is past the last code unit, so it closes the last range.
  for (let code = 0x80; code <= 0x10000; code += 1) {
    const inside = code < 0x10000 && property.test(String.fromCharCode(code));
    if (inside) {
      start ??= code;
    } else if (start !== undefined) {
      ranges += `${String.fromCharCode(start)}-${String.fromCharCode(code - 1)}`;
      start = undefined;
    }
  }
  return String.raw`${ranges}\ud800-\udfff`;
}

// Letters, combining marks and digits of any script: macOS and some tools write "é" as "e" and a
// combining accent.
const EMAIL_CHARACTER = `A-Za-z0-9${codeUnitsOutsideAscii(/[\p{L}\p{M}\p{N}]/u)}`;
const TOP_LEVEL_DOMAIN_CHARACTER = `A-Za-z${codeUnitsOutsideAscii(/[\p{L}\p{M}]/u)}`;

// In a URL, an at sign is written %40.
const AT_SIGN = '(?:@|%40)';

// The runner's command to mask a value, which it takes in any letter case, and its old form.
const MASK_COMMAND = String.raw`(?:::add-mask::|##\[add-mask\])`;

// A quote that is still open where the command starts. In `echo "a" ::add-mask::…`, both have
// closed. So it comes after a space or punctuation, and only whole quoted texts and apostrophes are
// between it and the command. One with nothing but spaces after it is the first of the line. The
// limits keep a line with many commands fast. When no quote is found, the whole line is hidden.
const NO_QUOTES = String.raw`[^"'\r\n]{0,200}`;
const QUOTED_TEXT = String.raw`(?:"[^"\r\n]{0,200}"|'[^'\r\n]{0,200}'|(?<=[a-z])'(?=[a-z]))`;
const QUOTE_OPENS = String.raw`(?:^|[\s=:,;([{<>|&$"'\`]|\bb)(?<quote>\\*["'])`;
const OPEN_QUOTE =
  String.raw`(?<=${QUOTE_OPENS}(?:` +
  String.raw`(?=\S)${NO_QUOTES}(?:${QUOTED_TEXT}${NO_QUOTES}){0,5}?|(?<!["']${NO_QUOTES}["'])[ \t]{1,20})${MASK_COMMAND})`;

// What stays visible after the command, when it is the whole value: nothing, a word that says
// there is no value, or a marker.
const KEPT_MASKED_VALUE = String.raw`[ \t]*(?:(?:${NO_VALUE}|\[REDACTED:[a-z-]+\])[ \t]*)?`;
const LINE_END = String.raw`(?:[\r\n]|$)`;
const NOT_KEPT_IN_QUOTES = String.raw`(?!${KEPT_MASKED_VALUE}(?:${LINE_END}|\k<quote>(?:\\*["'\])}]){0,8}(?:[\s,;&|]|\\+[nrt]|$)))`;

// At least `min` characters from `chars`, as {min} then *, never {min,}: V8 runs out of
// backtracking stack when a {min,} repeat runs over a few megabytes, and redaction fails.
function atLeast(min: number, chars: string): string {
  return `${chars}{${String(min)}}${chars}*`;
}

// The order matters. Private keys come first, because they span lines and their body must not
// be matched piece by piece. Secrets with a known format come next, so they keep their specific
// kind. Secrets found by their context come last, and skip anything already redacted.
//
// Nothing here needs a word boundary before a token or a header: in JSON, a line break is written
// as \n, and its "n" touches what comes next.
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: 'private-key',
    // A key that is cut off is redacted to the end of the log: losing some log beats leaking a key.
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  {
    kind: 'github-token',
    // Classic tokens (ghp_, gho_, ghu_, ghs_, ghr_) and fine-grained ones (github_pat_). Today's
    // installation token, also the GITHUB_TOKEN of Actions, is ghs_, the app id and a JWT, so its
    // pattern takes dots, dashes and underscores too. It starts a word, or comes after an escape
    // written as text or for a URL (%3D), because names like test_weighs_items_… hold "ghs_" too. A
    // dot right after it, such as a sentence's final period, goes into the marker: the token ends in
    // base64url, which has no dot.
    regex: new RegExp(
      String.raw`gh[pousr]_${atLeast(36, '[A-Za-z0-9]')}|(?:(?<![A-Za-z0-9])|${AFTER_ESCAPE}|(?<=%[0-9A-Fa-f]{2}))ghs_${atLeast(36, '[A-Za-z0-9._-]')}|github_pat_${atLeast(22, '[A-Za-z0-9_]')}`,
      'g',
    ),
  },
  {
    kind: 'aws-access-key',
    regex: /(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}/g,
  },
  {
    kind: 'google-api-key',
    regex: /AIza[A-Za-z0-9_-]{35}/g,
  },
  {
    kind: 'jwt',
    // Header and payload are base64url JSON, so both start with "eyJ" ('{"'). Only the first
    // "eyJ" of a word can start a token: a later one ends where the first does, with a shorter
    // header, so it fails whenever the first fails. The lookbehind skips the later ones, so a
    // long word like eyJ-eyJ-… is not scanned again from each one.
    regex: new RegExp(
      String.raw`eyJ(?<!eyJ[A-Za-z0-9_-]*?eyJ)${atLeast(8, '[A-Za-z0-9_-]')}\.eyJ${atLeast(8, '[A-Za-z0-9_-]')}\.[A-Za-z0-9_-]*`,
      'g',
    ),
  },
  {
    kind: 'masked-value',
    // echo "::add-mask::a value" && …, with no other quote in the value. It comes before the
    // patterns below, because in "::add-mask::TOKEN=value" they would take the closing quote too.
    // It leaves a word that may be an email address to its own pattern.
    regex: new RegExp(
      String.raw`${MASK_COMMAND}(?<=${QUOTE_OPENS}${MASK_COMMAND})${NOT_KEPT_IN_QUOTES}(?![^\s"':@%]*(?:@|%40)[^\s"':]*["'])` +
        String.raw`(?<secret>[^"'\r\n]+)(?<!\\)(?=${CLOSING_QUOTE})`,
      'gi',
    ),
  },
  // A credential can have several parts, so everything up to the end of the header is replaced:
  // the closing quote or bracket, or the end of the line. One pattern per place where the quote
  // can open.
  {
    kind: 'authorization-header',
    // "Authorization":["Bearer …"], up to the "]", since the list can hold several credentials or
    // name the header again, as Node does: authorization: [ 'Authorization', 'Bearer …' ].
    regex: new RegExp(
      String.raw`${AUTH_NAME}(?:\\*["'])?[ \t]*[:=]+>?[ \t]*\[[ \t]*b?\\*["'](?:${AUTH_SCHEME}[ \t]+){0,3}` +
        String.raw`(?![\s\\"']|${AUTH_SCHEME}[ \t]|\[REDACTED:[a-z-]+\]\\*["'][ \t]*\])` +
        String.raw`(?<secret>[^\r\n]+?(?=\\*["'][ \t]*\])|[^\r\n]+)`,
      'gi',
    ),
  },
  {
    kind: 'authorization-header',
    // "Authorization": "Bearer …", and ['Authorization', 'Bearer …']
    regex: new RegExp(
      String.raw`${AUTH_NAME}(?:(?:\\*["'])?[ \t]*[:=]+>?|\\*["'][ \t]*,)[ \t]*b?(?<quote>\\*["'])${AUTH_SECRET_START}${SECRET_TO_CLOSING_QUOTE}`,
      'gi',
    ),
  },
  {
    kind: 'authorization-header',
    // curl -H "Authorization: Bearer …"
    regex: new RegExp(
      String.raw`(?<!\\)(?<quote>\\*["'])${AUTH_NAME}[ \t]*[:=]+[ \t]*${AUTH_SECRET_START}${SECRET_TO_CLOSING_QUOTE}`,
      'gi',
    ),
  },
  {
    kind: 'authorization-header',
    // Authorization: Bearer …, and Go's map[Authorization:[Bearer …]]
    regex: new RegExp(
      String.raw`${AUTH_NAME}(?:\\*["'])?[ \t]*[:=]+>?[ \t]*(?:\[[ \t]*)?(?!\\*["']|\[)${AUTH_SECRET_START}(?<secret>[^\r\n]+)`,
      'gi',
    ),
  },
  {
    kind: 'url-password',
    // scheme://user:password@host, where the user may be empty (redis://:password@host) or an email
    // address (smtp://me@example.com:password@host). The search finds "://" first and only then
    // checks the scheme behind it. Starting from the scheme instead, a long word like a.a.a.… would
    // be scanned again from every letter in it.
    // The scheme may hold "_", which URLs don't allow but SQLAlchemy uses: oracle+cx_oracle://.
    // The password ends at the last "@" before a space or the next "://", since people forget to
    // escape "@" and "/". Stopping at "://" also keeps many URLs in one word from being rescanned.
    regex: new RegExp(
      String.raw`:\/\/(?<=[a-z][a-z0-9+._-]*:\/\/)[^\s:\/]*:${NOT_A_WEB_PORT}${NOT_A_PORT_IN_JSON}` +
        String.raw`(?<secret>${NOT_A_MARKER}(?!@)[^\s:]*(?::(?!\/\/)[^\s:]*)*)@`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // 'NAME=a value with spaces', as "set -x" prints it, and '--from-literal=name=value'. The quote
    // opens before the name, so the value goes to the closing one.
    regex: new RegExp(
      String.raw`(?<!\\)(?<quote>\\*["'])(?:[A-Za-z0-9_.-]+=)?${nameWith(SECRET_NAME_OR_PASS, NOT_A_FOLDER)}=` +
        String.raw`${NOT_ONLY_A_MARKER}${NOT_A_VALUE}${SECRET_TO_CLOSING_QUOTE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // NAME=value, NAME: value, "name": "value", "name" => "value" and --name=value.
    regex: new RegExp(
      String.raw`(?<![A-Za-z0-9_.-])${nameWith(SECRET_NAME_OR_PASS, NOT_A_FILE_LINE + NOT_A_METHOD_LINE + NOT_A_FOLDER + NOT_A_TEST_COUNT)}` +
        String.raw`${SEPARATOR}${NOT_A_MISSING_NAME}${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // --name value. What starts with "-" is the next flag, and "|", "<", ">" or "&" is the shell's.
    // The search finds "--" first and only then checks what is before it, which is much faster.
    regex: new RegExp(
      String.raw`--(?<=(?:(?<![A-Za-z0-9_.-])|${AFTER_ESCAPE})--)${nameWith(SECRET_NAME)}[ \t]+(?![-|<>&\s])${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // The name and the value in separate fields: {"name":"DB_PASSWORD","value":"…"}, as AWS and
    // Kubernetes print settings, and ParameterKey=DbPassword,ParameterValue=… The second field can
    // have any name that ends in "value".
    regex: new RegExp(
      String.raw`(?:name|key)(?:\\*["'])?[ \t]*[:=][ \t]*(?:b?\\*["'])?${nameWith(`${SECRET_NAME_OR_PASS}|authorization`)}` +
        String.raw`(?:\\*["'])?(?:[ \t]*[,;][^\r\n{}]{0,100}?|[ \t]+[a-z_]{0,40}?)value(?:\\*["'])?[ \t]*[:=][ \t]*(?=\S)${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // Lists: ['--name', 'value'] and ['x-api-key', 'value'] anywhere in them, and ['name', 'value']
    // only at the start, since 'password', 'email' can also be a list of fields. A "value" field that
    // the pattern above has checked is not an item of a list.
    regex: new RegExp(
      String.raw`(?<!\\)(?:(?<=[[(][ \t]{0,4})b?|(?=\\*["'][a-z0-9_.]*-))(?<name>\\*["'])${nameWith(SECRET_NAME)}\k<name>` +
        String.raw`(?:[ \t]*,[ \t]*|[ \t]+)(?=b?\\*["'])(?!\\*["'][a-z_]{0,40}value\\*["'][ \t]*:[ \t]*(?:\[REDACTED:|null\b|\\*"\\*"))${NOT_A_MISSING_NAME_IN_A_LIST}${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'email',
    // "git@" is the user of every SSH remote (git@github.com), not a person. The address ends before
    // a number from another script, such as a footnote's "²", which the domain can't hold.
    regex: new RegExp(
      String.raw`(?<![${EMAIL_CHARACTER}._%+-])(?!git@)[${EMAIL_CHARACTER}._%+-]+${AT_SIGN}` +
        String.raw`[${EMAIL_CHARACTER}-]+(?:\.[${EMAIL_CHARACTER}-]+)*\.[${TOP_LEVEL_DOMAIN_CHARACTER}]{2,}(?![${TOP_LEVEL_DOMAIN_CHARACTER}0-9_])`,
      'g',
    ),
  },
  {
    kind: 'masked-value',
    // Any other value after an open quote, up to the closing one. These two come after the patterns
    // above, which need the text around the command: https://user:password::add-mask::@host. In
    // echo "::add-mask::"value, the quote closes before the value, so the whole line goes.
    regex: new RegExp(
      String.raw`${MASK_COMMAND}${OPEN_QUOTE}${NOT_KEPT_IN_QUOTES}(?<secret>\k<quote>[^\r\n]+|[^\r\n]+?(?=${CLOSING_QUOTE})|[^\r\n]+)`,
      'gi',
    ),
  },
  {
    kind: 'masked-value',
    // ::add-mask::a value, with no quote open before it, up to the end of the line.
    regex: new RegExp(
      String.raw`${MASK_COMMAND}(?!${OPEN_QUOTE})(?!${KEPT_MASKED_VALUE}${LINE_END})(?<secret>[^\r\n]+)`,
      'gi',
    ),
  },
];
