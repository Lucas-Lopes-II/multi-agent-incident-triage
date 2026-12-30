import type { HiddenPlace } from './hidden-values.ts';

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
   * What to find. When the secret is only recognizable by its context (a header name, a
   * variable name), a named group `secret` marks the part to replace, and the rest stays. The
   * group is always the end of the match, because its position is counted from there. A value
   * without quotes ends where `nextSecret` says, so only its first character is matched, in the
   * group `word`, or in `line` when it can go on to the end of the line. In the group `url`, the
   * match can go on after the password. The flag `g` is needed too: the search goes on from the end
   * of each secret.
   */
  regex: RegExp;
};

// Already-redacted text, so a later pattern doesn't redact a marker again and count it twice.
const NOT_A_MARKER = String.raw`(?!["']?\[REDACTED:)`;

// JSON encoders write the characters around a secret as escapes: Gson's \u003d, \u003e and \u0026,
// System.Text.Json's \u0022 and \u0027, and PHP's \/. JSON inside JSON adds more backslashes. An
// escaped quote is a quote of its own, so \k<quote> closes a value only at one written the same way.
const AFTER_JSON_ESCAPE = String.raw`(?<=\\u00(?:2[267]|3[DdEe]))`;
const ESCAPED_QUOTE = String.raw`\\+u002[27]`;
export const QUOTE = String.raw`(?:\\*["']|${ESCAPED_QUOTE})`;
const DOUBLE_QUOTE = String.raw`(?:\\*"|\\+u0022)`;
export const EQUALS = String.raw`(?:=|\\+u003[Dd])`;
const COLON_OR_EQUALS = String.raw`(?:[:=]|\\+u003d)`;
// The open repeats are of a class, because one of a group over megabytes fills V8's stack.
const ASSIGNS = String.raw`(?:[:=]+(?:\\+u003d[:=]*){0,4}|(?:\\+u003d[:=]*){1,4})`;
const ASSIGNS_OR_ARROW = String.raw`${ASSIGNS}(?:>|\\+u003e)?`;
const SLASH = String.raw`\\*\/`;

// The end of a value: closing quotes and brackets, then a space (real, or written as \n, \r or
// \t), the end of the log or the next field. A lone comma is not an end, because a password can
// hold one.
const VALUE_END = String.raw`(?:\\+[nrt]|${ESCAPED_QUOTE}|[\\"'\])}]){0,8}(?:[,;]?(?:\s|$|\\+[nrt])|,${QUOTE}|(?<=["'27][\]}]{0,8}),[[{]|&|\\+u0026)`;

export const AUTH_SCHEME = '(?:bearer|basic|token|digest)';

// A marker that is the whole value, alone or after "Bearer", or a URL's password with the host after
// "@". One with other text after it may have the rest of a secret there.
const NOT_ONLY_A_MARKER = String.raw`(?!b?(?:${ESCAPED_QUOTE}|\\*["']?)(?:${AUTH_SCHEME}[ \t]+)?\[REDACTED:[a-z-]+\](?:@|${VALUE_END}))`;

// An escape written as text, such as \n, \t or \u003c. A name can start right after one.
const WRITTEN_ESCAPE = String.raw`\\(?:[nrt]|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})`;
const AFTER_ESCAPE = `(?<=${WRITTEN_ESCAPE})`;

// Where a word starts when only `characters` can be in it. The letters of a JSON escape before it,
// such as "u003d", are not a part of it.
function wordStart(characters: string): string {
  return String.raw`(?:(?<![${characters}])(?!(?<=\\)u00(?:2[267]|3[DdEe]))|${AFTER_JSON_ESCAPE})`;
}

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
export const SECRET_NAME_OR_PASS = String.raw`${SECRET_NAME}|(?:(?<![a-z0-9_.-])|${AFTER_ESCAPE})(?-i:[Pp]ass|PASS(?=${QUOTE}|[ \t]*${EQUALS}))(?![a-z0-9_.-])`;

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
  String.raw`(?![a-z0-9_]*?(?:${SECRET_NAME}))(?-i:[a-z])[a-z0-9_]{0,200}:\d{1,5}(?:-(?:>|\\+u003e)|[\s),]|$))`;

// "pass: 12, fail: 3" counts tests. It needs another count next to it, since a password can be a
// number too.
const OTHER_COUNT = String.raw`(?:\b|${AFTER_JSON_ESCAPE})(?:fail(?:ed|s|ures?)?|skip(?:ped|s)?|errors?|total|todo|tests)${QUOTE}?[ \t]{0,3}${COLON_OR_EQUALS}[ \t]{0,3}`;
const PASS_COUNT = String.raw`pass${QUOTE}?[ \t]{0,3}${COLON_OR_EQUALS}[ \t]{0,3}\d{1,6}`;
const BETWEEN_COUNTS = String.raw`(?:[^a-z0-9\r\n]|\\+u00(?:2[267]|3[de])){1,8}`;
const NOT_A_TEST_COUNT =
  String.raw`(?!${PASS_COUNT}${BETWEEN_COUNTS}${OTHER_COUNT}\d)` +
  String.raw`(?!(?<=${OTHER_COUNT}\d{1,6}${BETWEEN_COUNTS})${PASS_COUNT}${VALUE_END})`;

// PWD is also the shell's current folder.
const NOT_A_FOLDER = String.raw`(?!(?:OLD)?PWD[ \t]*${COLON_OR_EQUALS}[ \t]*(?:["']|${ESCAPED_QUOTE})?(?:${SLASH}|~|[a-z]:[\\\/]))`;

// Values that say a secret is missing, masked or only typed, not the secret itself. The model
// must see them: "DB_PASSWORD: undefined" is often the cause of a failure. In "\",{value" the second
// quote is more escaped, so it doesn't close an empty value.
export const NO_VALUE = String.raw`(?:undefined|null|none|nil|true|false|string|number|boolean|\*+|b?(?!(?<escape>\\*)["']\k<escape>\\)(?:\\*"\\*"|\\*'\\*')|b?(?<empty>${ESCAPED_QUOTE})\k<empty>)`;
const NOT_A_VALUE = `(?!${NO_VALUE}${VALUE_END})`;

// The name of a missing secret, often the cause of the failure, stays visible when the message
// says that it is missing: "Missing required secret: NPM_TOKEN" or "secret: NPM_TOKEN is not set".
// It has only capitals and underscores, and comes after ": " (or in a list there), never after "=".
// A quoted name needs a message without other quotes before it: {"type":"required","password": "…"}
// is not such a message.
const MISSING = String.raw`(?:\b|${AFTER_JSON_ESCAPE})(?:missing|required|not[ ]set)\b`;
const VARIABLE_NAME = '(?-i:(?:[A-Z]{1,40}_){1,10}[A-Z]{1,40})';
const NOT_A_MISSING_NAME =
  String.raw`(?!(?<=${MISSING}[^\r\n:=]{0,80}:[ ])${VARIABLE_NAME}\.?${VALUE_END})` +
  String.raw`(?!(?<=${MISSING}[^\r\n:="']{0,80}:[ ])${QUOTE}${VARIABLE_NAME}${QUOTE}\.?${VALUE_END})` +
  String.raw`(?!(?<=:[ ])${QUOTE}?${VARIABLE_NAME}${QUOTE}?[ ](?:(?:is|was|are)[ ])?${MISSING})`;
const NOT_A_MISSING_NAME_IN_A_LIST = String.raw`(?!(?<=${MISSING}[^\r\n:="']{0,80}:[ ][^\r\n:=]{0,400})${QUOTE}${VARIABLE_NAME}${QUOTE})`;

// Before a quote that can close the value or belong to it: a backslash, \', '" or a colon.
const UNCLEAR_BEFORE = String.raw`\\|\\'|'\\*"|:[ \t]{0,3}b?`;

// The quote that closes a value is not an escaped one, nor one right after ": ", which opens another
// value. It has none of these after it:
// - a letter, a digit or another quoted text, which the shell joins to the value, unless it is part
//   of an escape written as text, as in 'value'\nError;
// - ": " and a quote, as in "{"api_key": "…"}", where a name would be taken for the value;
// - the rest of '\'' or '"'"', which is how the shell and Python write a quote inside a value. The
//   escaped forms end in 7, the last digit of \u0027.
const CLOSING_QUOTE =
  String.raw`(?<!${UNCLEAR_BEFORE}|\k<quote>\\+\k<quote>(?<=7)|\k<quote>${DOUBLE_QUOTE}(?=\\+u0027(?:${DOUBLE_QUOTE}\\+u0027|[^\s\\"',;:)\]}&|]))|(?:\k<quote>${DOUBLE_QUOTE}){2}(?=\\+u0027))\k<quote>` +
  String.raw`(?!(?!\\*${WRITTEN_ESCAPE})\\*["']?[a-z0-9]|${ESCAPED_QUOTE}[a-z0-9]|[ \t]*${ASSIGNS_OR_ARROW}[ \t]*b?${QUOTE}` +
  String.raw`|\\+''|\\+\k<quote>\k<quote>(?<=7)|${DOUBLE_QUOTE}(?:'|\k<quote>(?<=7))${DOUBLE_QUOTE})`;

// In \'\'', the last quote opens again after the shell's ab\, and closes Python's ab''. Once it is
// \u0027, nothing tells them apart, so the rest of the line is hidden.
const UNCLEAR_QUOTE = String.raw`(?:\\\k<quote>\\+\k<quote>\k<quote>|(?:"|\\u0022)\k<quote>(?:${DOUBLE_QUOTE}\k<quote>){2})(?<=7)[^\r\n]*`;

// The rest of a value whose quote opened before it, or the rest of the line if it never closes.
// Every quote starts with one of ["'\], and to look for that first makes the long check rare.
const SECRET_TO_CLOSING_QUOTE = String.raw`(?<secret>[^\r\n]+?(?=["'\\])(?:(?=${CLOSING_QUOTE})|${UNCLEAR_QUOTE})|[^\r\n]+)`;

// A quoted value ends at the same kind of quote that opened it, \" included, or at the end of the
// line if none does. It is looked for first, as above. "Bearer" or "Basic" goes with the value.
// Bash writes a value with a line break as $'…', and Python writes bytes as b'…'.
// This quote is hidden with the value, so its group is `own`, not `quote`.
const VALUE = (
  String.raw`(?:(?:bearer|basic)[ \t]+(?![- \t]))?` +
  String.raw`(?:[$b]?(?<quote>${QUOTE})(?:[^\r\n]*?(?=(?:["\\]|\\u0022)?\k<quote>)(?:${CLOSING_QUOTE}|${UNCLEAR_QUOTE})|[^\r\n]*)|(?<word>\S))`
).replaceAll('<quote>', '<own>');

/** The value that a text starts with, up to its closing quote when it has quotes of its own. */
export const FIRST_VALUE = new RegExp(`^${VALUE}`, 'i');

const SECRET_VALUE = String.raw`${NOT_ONLY_A_MARKER}${NOT_A_VALUE}(?<secret>${VALUE})`;

// What comes between a name and its value. "::" is not a separator, because it joins the parts of
// a test's name (test_token.py::test_refresh), except in ::set-output name=token::value.
const SEPARATOR =
  String.raw`(?:(?<=\bname${EQUALS}[A-Za-z0-9_.-]{1,100})::` +
  String.raw`|${QUOTE}?[ \t]*(?!::)${ASSIGNS_OR_ARROW}[ \t]*(?![:=>\s]|(?:\\{1,2}|\\{4})u003[de]))`;

// "Bearer" and the like stay visible, and only the credential after them is replaced.
const AUTH_NAME = '(?:proxy-)?authorization';
const AUTH_SECRET_START = String.raw`(?:${AUTH_SCHEME}[ \t]+){0,3}(?=\S)${NOT_ONLY_A_MARKER}(?!${AUTH_SCHEME}(?:[ \t\r\n\\"'\]]|$))`;

// The web's URLs often have a port and then an "@": http://localhost:4873/@types/node. In other
// URLs, such as postgres://app:12/rest@db, the same shape is more likely a password.
const NOT_A_WEB_PORT = String.raw`(?!(?<=https?:${SLASH}${SLASH}[^\s:\/]*:)\d{1,5}(?:${SLASH}|[?#]))`;

// In compact JSON, the next field comes right after the port: "redis://localhost:6379","email":…
const NOT_A_PORT_IN_JSON = String.raw`(?!\d{1,5}(?:${SLASH}[^\s"'@:]*?)?${QUOTE}[\])}]{0,8},[{[(]{0,8}${QUOTE})`;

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
export const MASK_COMMAND = String.raw`(?:::add-mask::|##\[add-mask\])`;

// A quote that is still open where the command starts. In `echo "a" ::add-mask::…`, both have
// closed. So it comes after a space or punctuation, and only whole quoted texts and apostrophes are
// between it and the command. One with nothing but spaces after it is the first of the line. When no
// quote is found, the whole line is hidden. The limits keep a line with many commands fast. So does
// \(?!\*u…): all the backslashes of an escaped quote are its own, so there is one way to read them.
const NO_QUOTES = String.raw`(?:[^"'\r\n\\]|\\(?!\\*u002[27])){0,200}`;
const QUOTED_TEXT = String.raw`(?:"[^"\r\n]{0,200}"|'[^'\r\n]{0,200}'|\\+u0022${NO_QUOTES}\\+u0022|\\+u0027${NO_QUOTES}\\+u0027|(?<=[a-z])(?:'|\\+u0027)(?=[a-z]))`;
const QUOTE_OPENS = String.raw`(?:^|[\s=:,;([{<>|&$"'\`]|\bb|${AFTER_ESCAPE})(?<quote>${QUOTE})`;
const OPEN_QUOTE =
  String.raw`(?<=${QUOTE_OPENS}(?:` +
  String.raw`(?=\S)${NO_QUOTES}(?:${QUOTED_TEXT}${NO_QUOTES}){0,5}?|(?<!${QUOTE}${NO_QUOTES}${QUOTE})[ \t]{1,20})${MASK_COMMAND})`;
const NO_OPEN_QUOTE = `(?!${OPEN_QUOTE.replace('?<quote>', '?:')})`;

// What stays visible after the command, when it is the whole value: nothing, a word that says
// there is no value, or a marker.
const KEPT_MASKED_VALUE = String.raw`[ \t]*(?:(?:${NO_VALUE}|\[REDACTED:[a-z-]+\])[ \t]*)?`;
const LINE_END = String.raw`(?:[\r\n]|$)`;
// The rest of '\'' or '"'"', a quote inside the value, so the value goes on after it.
const QUOTE_GOES_ON = String.raw`(?:\\+\k<quote>|${DOUBLE_QUOTE}\k<quote>${DOUBLE_QUOTE})\k<quote>`;
const NOT_KEPT_IN_QUOTES =
  String.raw`(?![ \t]*\[REDACTED:[a-z-]+\][ \t]*${CLOSING_QUOTE})` +
  String.raw`(?!(?![ \t]*\k<quote>${QUOTE_GOES_ON})${KEPT_MASKED_VALUE}(?:${LINE_END}|\k<quote>(?!${QUOTE_GOES_ON})(?:\\*["'\])}]|${ESCAPED_QUOTE}){0,8}(?:[\s,;&|]|\\+(?:[nrt]|u0026)|$)))`;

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
    // written as text, because names like test_weighs_items_… hold "ghs_" too. A dot right after
    // it, such as a sentence's final period, goes into the marker: the token ends in base64url,
    // which has no dot. %3D is a "=" in a URL.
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
    // echo "::add-mask::a value" && …, with no other quote in the value. In "::add-mask::TOKEN=value",
    // the patterns below would take the closing quote too. An email address keeps its own kind.
    regex: new RegExp(
      String.raw`${MASK_COMMAND}(?<=${QUOTE_OPENS}${MASK_COMMAND})${NOT_KEPT_IN_QUOTES}(?![^\s"':@%]{0,200}(?:@|%40)[^\s"':]*?${QUOTE})` +
        String.raw`(?<secret>(?:[^"'\r\n\\]|\\(?!\\*u002[27])){1,200}?)(?=${CLOSING_QUOTE})`,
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
    // Only the first backslash of a run can start the quote, or a long run is read again from each one.
    regex: new RegExp(
      String.raw`${AUTH_NAME}${QUOTE}?[ \t]*${ASSIGNS_OR_ARROW}[ \t]*\[[ \t]*b?${QUOTE}(?:${AUTH_SCHEME}[ \t]+){0,3}` +
        String.raw`(?![\s"']|${QUOTE}[ \t]*[\],]|${AUTH_SCHEME}[ \t]|\[REDACTED:[a-z-]+\]${QUOTE}[ \t]*\])` +
        String.raw`(?<secret>[^\r\n]+?(?=(?<!\\)${QUOTE}[ \t]*\])|[^\r\n]+)`,
      'gi',
    ),
  },
  {
    kind: 'authorization-header',
    // "Authorization": "Bearer …", and ['Authorization', 'Bearer …']
    regex: new RegExp(
      String.raw`${AUTH_NAME}(?:${QUOTE}?[ \t]*${ASSIGNS_OR_ARROW}|${QUOTE}[ \t]*,)[ \t]*b?(?<quote>${QUOTE})${AUTH_SECRET_START}${SECRET_TO_CLOSING_QUOTE}`,
      'gi',
    ),
  },
  {
    kind: 'authorization-header',
    // curl -H "Authorization: Bearer …". An empty one in escaped quotes is left to the next pattern.
    regex: new RegExp(
      String.raw`(?<!\\)(?<quote>${QUOTE})${AUTH_NAME}[ \t]*${ASSIGNS}[ \t]*${AUTH_SECRET_START}(?!(?=\\+u)\k<quote>)${SECRET_TO_CLOSING_QUOTE}`,
      'gi',
    ),
  },
  {
    kind: 'authorization-header',
    // Authorization: Bearer …, and Go's map[Authorization:[Bearer …]]
    regex: new RegExp(
      String.raw`${AUTH_NAME}${QUOTE}?[ \t]*${ASSIGNS_OR_ARROW}[ \t]*(?:\[[ \t]*)?(?!${QUOTE}|\[)${AUTH_SECRET_START}(?<secret>(?<line>[^\r\n]))`,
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
      String.raw`:${SLASH}${SLASH}(?<=[a-z][a-z0-9+._-]*:${SLASH}${SLASH})[^\s:\/]*:${NOT_A_WEB_PORT}${NOT_A_PORT_IN_JSON}` +
        String.raw`(?<url>${NOT_A_MARKER}(?!@)[^\s:]*(?::(?!${SLASH}${SLASH})[^\s:]*)*)(?=@)`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // 'NAME=a value with spaces', as "set -x" prints it, and '--from-literal=name=value'. The quote
    // opens before the name, so the value goes to the closing one.
    regex: new RegExp(
      String.raw`(?<!\\)(?<quote>${QUOTE})(?:[A-Za-z0-9_.-]+${EQUALS})?${nameWith(SECRET_NAME_OR_PASS, NOT_A_FOLDER)}${EQUALS}` +
        String.raw`${NOT_ONLY_A_MARKER}${NOT_A_VALUE}${SECRET_TO_CLOSING_QUOTE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // NAME=value, NAME: value, "name": "value", "name" => "value" and --name=value.
    regex: new RegExp(
      String.raw`${wordStart('A-Za-z0-9_.-')}${nameWith(SECRET_NAME_OR_PASS, NOT_A_FILE_LINE + NOT_A_METHOD_LINE + NOT_A_FOLDER + NOT_A_TEST_COUNT)}` +
        String.raw`${SEPARATOR}${NOT_A_MISSING_NAME}${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // --name value. What starts with "-" is the next flag, and "|", "<", ">" or "&" is the shell's,
    // but not \&, which JSON writes with three backslashes.
    // The search finds "--" first and only then checks what is before it, which is much faster.
    regex: new RegExp(
      String.raw`--(?<=(?:(?<![A-Za-z0-9_.-])|${AFTER_ESCAPE})--)${nameWith(SECRET_NAME)}[ \t]+(?![-|<>&\s]|(?:\\{1,2}|\\{4})u00(?:26|3e))${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // The name and the value in separate fields: {"name":"DB_PASSWORD","value":"…"}, as AWS and
    // Kubernetes print settings, and ParameterKey=DbPassword,ParameterValue=… The second field can
    // have any name that ends in "value".
    regex: new RegExp(
      String.raw`(?:name|key)${QUOTE}?[ \t]*${COLON_OR_EQUALS}[ \t]*(?:b?${QUOTE})?${nameWith(`${SECRET_NAME_OR_PASS}|authorization`)}` +
        String.raw`${QUOTE}?(?:[ \t]*[,;][^\r\n{}]{0,100}?|[ \t]+[a-z_]{0,40}?)value${QUOTE}?[ \t]*${COLON_OR_EQUALS}[ \t]*(?=\S)${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'secret-variable',
    // Lists: ['--name', 'value'] and ['x-api-key', 'value'] anywhere in them, and ['name', 'value']
    // only at the start, since 'password', 'email' can also be a list of fields. A "value" field that
    // the pattern above has checked is not an item of a list.
    regex: new RegExp(
      String.raw`(?<!\\)(?:(?<=[[(][ \t]{0,4})b?|(?=${QUOTE}[a-z0-9_.]*-))(?<name>${QUOTE})${nameWith(SECRET_NAME)}\k<name>` +
        String.raw`(?:[ \t]*,[ \t]*|[ \t]+)(?=b?${QUOTE})(?!${QUOTE}[a-z_]{0,40}value${QUOTE}[ \t]*:[ \t]*(?:\[REDACTED:|null\b|${DOUBLE_QUOTE}{2}))${NOT_A_MISSING_NAME_IN_A_LIST}${SECRET_VALUE}`,
      'gi',
    ),
  },
  {
    kind: 'email',
    // "git@" is the user of every SSH remote (git@github.com), not a person. The address ends before
    // a number from another script, such as a footnote's "²", which the domain can't hold.
    regex: new RegExp(
      String.raw`${wordStart(`${EMAIL_CHARACTER}._%+-`)}(?!git@)[${EMAIL_CHARACTER}._%+-]+${AT_SIGN}` +
        String.raw`[${EMAIL_CHARACTER}-]+(?:\.[${EMAIL_CHARACTER}-]+)*\.[${TOP_LEVEL_DOMAIN_CHARACTER}]{2,}(?![${TOP_LEVEL_DOMAIN_CHARACTER}0-9_])`,
      'g',
    ),
  },
  {
    kind: 'masked-value',
    // Any other value, up to the closing quote, the next command or else the end of the line. It comes
    // after the patterns above, which need the text around it: https://user:password::add-mask::@host.
    // Without an open quote, the first command of a line hides the others.
    regex: new RegExp(
      String.raw`${MASK_COMMAND}(?:${NO_OPEN_QUOTE}(?!${KEPT_MASKED_VALUE}${LINE_END})(?<line>[^\r\n])|${OPEN_QUOTE}${NOT_KEPT_IN_QUOTES}` +
        String.raw`(?<secret>\k<quote>[^\r\n]+|[^\r\n]+?(?:(?=${CLOSING_QUOTE}|${MASK_COMMAND})|${UNCLEAR_QUOTE})|[^\r\n]+))`,
      'gi',
    ),
  },
];

/** The secrets that only the text around them shows, in the order in which their patterns run. */
export const IN_CONTEXT = SECRET_PATTERNS.filter(({ kind }) =>
  /^(?:authorization-header|url-password|secret-variable)$/.test(kind),
);
/** The same patterns, each only where it is asked to look. */
const HERE = new Map(
  IN_CONTEXT.map(({ regex }) => [regex, new RegExp(regex, 'iy')]),
);

// After a quote, the next field of a compact JSON line, as in {"msg":"token=value","level":"info"}.
const NEXT_FIELD = new RegExp(String.raw`[\]}]*,(?:${QUOTE}|[[{])`, 'iy');
// Where a quote opens an item of a list, also as Python's rb'…', and where it can open a text in any other value.
const ITEM_START = /(?<=[[{(,:](?:\s|\\+[nrt])*[a-z]{0,2})/iy;
const NEW_TEXT = new RegExp(`(?<![a-z0-9])|(?<=\\bb)|${AFTER_ESCAPE}`, 'iy');
const isAt = (place: RegExp, text: string, index: number) => {
  place.lastIndex = index;
  return place.test(text);
};
// A word that names another value, as in credentials: api_key = value.
const GOES_ON = new RegExp(
  String.raw`(?<=[:=>{[(]|\\u003[de])[ \t]|[ \t]+${COLON_OR_EQUALS}`,
  'iy',
);

/**
 * Finds the next secret of a pattern, from its `lastIndex`, which is then the end of the secret.
 * Where a value without quotes ends is not in the patterns: they would read a line with many fields
 * again from each of its values, in time that grows with its square.
 */
export function nextSecret(regex: RegExp, text: string) {
  const match = regex.exec(text);
  if (!match) return;
  const { secret, quote, own, word, line, url } = match.groups ?? {};
  const start = regex.lastIndex - (secret ?? line ?? url ?? match[0]).length;
  if (word ?? line)
    regex.lastIndex = endOfUnquoted(text, regex.lastIndex - 1, !line);
  if (url) {
    // The last "@" before the next field, as in {"url":"https://x:value@host","by":"me@host"}.
    const field = endOfUnquoted(url, 0, false);
    const at = field < url.length ? url.lastIndexOf('@', field) : 0;
    if (at > 0) regex.lastIndex = start + at;
  }
  const isOwn = own !== undefined;
  const { index } = match;
  return { index, start, end: regex.lastIndex, quote: own ?? quote, isOwn };
}

/**
 * A word ends at the next space, unless it opens a bracket or names another value: then the secret is
 * further on, and the rest of the line goes too. Both end before the next field of a JSON line, but
 * only at a quote that is less escaped than those inside the value, as in tokens: ["value","value"].
 * It reads each character once, without a pattern, because a log can have millions of values.
 */
function endOfUnquoted(text: string, start: number, isWord: boolean): number {
  // A list or an object can start later too, as in tokens: api: ["value"].
  const opensList = (at: number) => '[{('.includes(text.charAt(at) || ' ');
  let isList = opensList(start);
  let goesOn = !isWord || isList;
  // How escaped the quotes that opened inside are, for " and ', and the one that is still open.
  const depths = { '"': Infinity, "'": Infinity };
  let open: string | undefined;
  for (let at = start; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 10 || code === 13) return at;
    if (code <= 32 || code >= 128) {
      if (!goesOn && !/\s/.test(text.charAt(at))) continue;
      if (!goesOn && !isAt(GOES_ON, text, at)) return at;
      goesOn = true;
      isList ||= opensList(at + 1);
    }
    if (code !== 34 && code !== 39 && code !== 92) continue;
    const first = at;
    while (text.charCodeAt(at) === 92) at++;
    const backslashes = at - first;
    const escaped = /^u002[27]/.test(text.slice(at, at + 5));
    if (escaped) at += 4;
    const last = text.charAt(at);
    const quote = last === '"' || (escaped && last === '2') ? '"' : "'";
    if (!escaped && last !== quote) {
      at--;
      continue;
    }
    const depth = depthOf(backslashes, escaped);
    // Inside an item, the other kind of quote is a part of its text.
    if (isList && open && open !== quote) continue;
    if (depth >= depths[quote]) {
      if (depth === depths[quote]) open = open ? undefined : quote;
      // Python doubles the backslash of \" and not the quote, so it can also be inside the item. Then
      // no quote of the other kind ends the value.
      if (isList && backslashes + 1 !== 2 ** depth)
        depths[quote === '"' ? "'" : '"'] = 0;
      continue;
    }
    const isNew = depths[quote] === Infinity;
    if (isAt(NEXT_FIELD, text, at + 1)) {
      if (!(isList && isNew && isAt(ITEM_START, text, first))) return first;
    } else if (!isList && !isAt(NEW_TEXT, text, first)) continue;
    depths[quote] = depth;
    open = quote;
    isList ||= opensList(first - 1);
  }
  return text.length;
}

/**
 * How many times JSON escaped a quote, from the backslashes before it. Those that end the text before
 * the quote double each time, so they don't change the lowest bit: \" and \\\\\" are both 1. An encoder
 * that writes \u0022 for the first time doubles its backslash later.
 */
function depthOf(backslashes: number, escaped: boolean): number {
  const lowestBit = (number: number) => 31 - Math.clz32(number & -number);
  if (!escaped) return lowestBit(backslashes + 1);
  const later = lowestBit(backslashes);
  return later + lowestBit((backslashes >> later) + 1);
}

const UNCLEAR_START = new RegExp(`(?<=${UNCLEAR_BEFORE})`, 'iy');
// The end of the text is left out, because the whole hidden text counts already.
const AFTER_CLOSING = new RegExp(
  String.raw`[\s)\]},;.:&|>\x60]|${QUOTE}|${SLASH}>|\\+(?:[nrt]|u00(?:0[ad9]|26|3e))`,
  'iy',
);

/**
 * Where a hidden text can end before its last character: after each quote that can close it or belong
 * to it. The first one that is as escaped as the opening quote is the last one. Of the others, only
 * the first counts: where \" can't close the text, it is an escape, and so are the ones after it.
 */
export function unclearEndsOf(hidden: string, quote: string): number[] {
  const ends: number[] = [];
  const depth = depthOfQuote(quote, quote.length);
  let isFirstOther = true;
  let end = 0;
  for (;;) {
    const start = hidden.indexOf(quote, end);
    if (start === -1) return ends;
    end = start + quote.length;
    const isSame = depthOfQuote(hidden, end) === depth;
    if (!isSame && !isFirstOther) continue;
    isFirstOther &&= isSame;
    if (!isAt(UNCLEAR_START, hidden, start)) continue;
    if (!isAt(AFTER_CLOSING, hidden, end)) continue;
    ends.push(end);
    if (isSame) return ends;
  }
}

function depthOfQuote(text: string, end: number): number {
  const isEscaped = '27'.includes(text.charAt(end - 1));
  const last = end - (isEscaped ? 'u0022' : '"').length;
  let first = last;
  while (text[first - 1] === '\\') first -= 1;
  return depthOf(last - first, isEscaped);
}

/** More than what can be between the name of a secret and the start of its value. */
const MAX_TO_VALUE = 200;
/** How far before the end of a hidden text a name can be, when the end is inside its long value. */
const MAX_BEFORE = 10_000;

const CLOSED = new RegExp(`(?<=${QUOTE})(?=${AFTER_CLOSING.source})`, 'i');

/**
 * Where the value of a secret can end first: after any quote that can close it, or at its end. One
 * without an opening quote ends before the next field already, and a log can have millions of them.
 */
export function firstEndOf(
  text: string,
  { start, end, quote }: HiddenPlace,
): number {
  const closed = quote ? text.slice(start, end).search(CLOSED) : -1;
  return closed === -1 ? end : start + closed;
}

/**
 * The secret whose name is in this part of a hidden text and whose value goes on after it, as in
 * API_KEY="value:" DB_PASSWORD="#other". No pattern finds it there. The text is the original one,
 * because a marker can stand for the quote that closes a value.
 */
export function secretOver(
  text: string,
  start: number,
  until: number,
): HiddenPlace | undefined {
  // A line can be the whole log.
  const from = Math.max(start, until - MAX_BEFORE);
  const rest = text.slice(from);
  // No secret goes on after a line break, and the next line costs time.
  const near = rest
    .slice(0, until - from + MAX_TO_VALUE)
    .replace(/[\r\n][^]*/, '');
  let first: (HiddenPlace & { index: number }) | undefined;
  for (const { kind, regex } of IN_CONTEXT) {
    const here = HERE.get(regex);
    if (!here) continue;
    regex.lastIndex = 0;
    let found = nextSecret(regex, near);
    while (found && from + found.end <= until) {
      regex.lastIndex = found.start;
      found = nextSecret(regex, near);
    }
    if (!found || from + found.index >= until) continue;
    here.lastIndex = found.index;
    // To read it again takes time, and what follows a secret can only change its end near the cut.
    const isWhole = found.end + MAX_TO_VALUE / 2 < near.length;
    const whole = isWhole ? found : nextSecret(here, rest);
    if (!whole || (first && first.index <= whole.index)) continue;
    const place = { start: from + whole.start, end: from + whole.end };
    first = { ...whole, ...place, kind };
  }
  return first;
}
