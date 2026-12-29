import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { seededRandom } from '../../tests/support/generated-runs.ts';
import { marker, redact, removeHiddenCharacters } from './redact.ts';

const TIMESTAMP = '2026-11-28T10:15:42.1234567Z';
const ESC = String.fromCharCode(27);

describe('redact: secrets found by their context', () => {
  it.each([
    [
      'a bearer token in a header',
      (s: string) => `Authorization: Bearer ${s}`,
      'Authorization: Bearer [REDACTED:authorization-header]',
    ],
    [
      'a basic credential in a curl command',
      (s: string) =>
        `curl -H "Authorization: Basic ${s}" https://api.example.com`,
      'curl -H "Authorization: Basic [REDACTED:authorization-header]" https://api.example.com',
    ],
    [
      'a GitHub-style token header',
      (s: string) => `authorization: token ${s}`,
      'authorization: token [REDACTED:authorization-header]',
    ],
    [
      'a password in a URL',
      (s: string) => `Pushing to https://deploy:${s}@registry.example.com/app`,
      'Pushing to https://deploy:[REDACTED:url-password]@registry.example.com/app',
    ],
    [
      'a password in a URL with no user name',
      (s: string) => `Connecting to redis://:${s}@cache:6379`,
      'Connecting to redis://:[REDACTED:url-password]@cache:6379',
    ],
    [
      'a password in a URL whose scheme has an underscore',
      (s: string) => `Connecting to oracle+cx_oracle://scott:${s}@db/app`,
      'Connecting to oracle+cx_oracle://scott:[REDACTED:url-password]@db/app',
    ],
    [
      'a password variable',
      (s: string) => `DB_PASSWORD=${s}`,
      'DB_PASSWORD=[REDACTED:secret-variable]',
    ],
    [
      'a quoted token variable',
      (s: string) => `export NPM_TOKEN="${s}"`,
      'export NPM_TOKEN=[REDACTED:secret-variable]',
    ],
    [
      'a JSON secret with spaces in it',
      (s: string) => `{"client_secret": "${s} and more words"}`,
      '{"client_secret": [REDACTED:secret-variable]}',
    ],
    [
      'a YAML API key',
      (s: string) => `  api-key: ${s}`,
      '  api-key: [REDACTED:secret-variable]',
    ],
    [
      'a password flag',
      (s: string) => `mysql --password=${s} -h db`,
      'mysql --password=[REDACTED:secret-variable] -h db',
    ],
    [
      'a password variable with a long name',
      (s: string) => `${'SERVICE_'.repeat(20)}PASSWORD=${s}`,
      `${'SERVICE_'.repeat(20)}PASSWORD=[REDACTED:secret-variable]`,
    ],
  ])(
    'GR-001: redacts %s and keeps its context',
    (_name, makeLine, expected) => {
      const secret = fakeSecrets.password();
      const result = redact(makeLine(secret));

      expect(result.text).toBe(expected);
      expect(result.text).not.toContain(secret);
    },
  );

  // Redacting more than the secret is fine in these, so they only check that it is gone.
  it.each([
    ['a value with a comma', (s: string) => `DB_PASSWORD=ab,${s}`],
    ['a value with a semicolon', (s: string) => `DB_PASSWORD=ab;${s}`],
    ['a value after a mask', (s: string) => `DB_PASSWORD=***,${s}`],
    ['escaped JSON', (s: string) => `{\\"password\\":\\"${s}\\"}`],
    ['escaped JSON, spaced', (s: string) => `{\\"password\\": \\"a ${s}\\"}`],
    ['an escaped quote', (s: string) => `{"password":"ab\\"${s}"}`],
    [
      'an escaped quote in escaped JSON',
      (s: string) => `{\\"password\\":\\"ab\\\\\\"${s}\\"}`,
    ],
    ['a quoted value cut off by the line', (s: string) => `PASSWORD="a ${s}`],
    [
      'JSON inside a secret field',
      (s: string) => `credentials: {"api_key": "a ${s}"}`,
    ],
    ['a nested object', (s: string) => `secret = { user: bob, pin: ${s} }`],
    ['a name after a name', (s: string) => `token: password: ${s}`],
    ['a chained assignment', (s: string) => `token = api_key = ${s}`],
    ['a Ruby hash', (s: string) => `"password" => "a ${s}"`],
    ['a Go assignment', (s: string) => `password := "a ${s}"`],
    ['a URL password with "@"', (s: string) => `postgres://app:pa@${s}@db/x`],
    ['a URL password with "/"', (s: string) => `postgres://app:pa/${s}@db/x`],
    ['an ApiKey header', (s: string) => `Authorization: ApiKey ${s}`],
    ['a Negotiate header', (s: string) => `Authorization: Negotiate ${s}`],
    [
      'an AWS signature header',
      (s: string) =>
        `Authorization: AWS4-HMAC-SHA256 Credential=x/eu, SignedHeaders=host, Signature=${s}`,
    ],
    [
      'a digest header in a curl command',
      (s: string) =>
        `curl -H 'Authorization: Digest username="bob", response="${s}"' https://x`,
    ],
    ['a JSON array', (s: string) => `{"Authorization":["Bearer ${s}"]}`],
    [
      'Go headers',
      (s: string) => `map[Authorization:[Bearer ${s}] Accept:[*]]`,
    ],
    ['a repeated scheme', (s: string) => `Authorization: Bearer Bearer ${s}`],
    ['a short name', (s: string) => `DB_PASS=${s}`],
    ['a camel-case name', (s: string) => `dbPass: ${s}`],
    ['MYSQL_PWD', (s: string) => `MYSQL_PWD=${s}`],
    ['an ODBC string', (s: string) => `Server=db;Uid=app;Pwd=${s};`],
    ['a passphrase', (s: string) => `SSH_PASSPHRASE=${s}`],
    ['an encryption key', (s: string) => `ENCRYPTION_KEY=${s}`],
    [
      'an Azure connection string',
      (s: string) => `AccountName=shop;AccountKey=${s}==;EndpointSuffix=x`,
    ],
    ['a flag with a space', (s: string) => `mysql --password ${s} -h db`],
    ['a quoted flag value', (s: string) => `cli --api-key "a ${s}" --json`],
    ['a signing key', (s: string) => `SIGNING_KEY=${s}`],
    ['a master key', (s: string) => `RAILS_MASTER_KEY=${s}`],
    ['a value in brackets', (s: string) => `TOKENS=(ab ${s})`],
    // Lists of arguments and headers, as tools print them when a command fails.
    [
      'a Node argument list',
      (s: string) => `spawnargs: [ '--password', '${s}' ]`,
    ],
    [
      'a Python argument list',
      (s: string) => `Command '['false', '--password', '${s}']' returned 1`,
    ],
    ['a JSON argument list', (s: string) => `["--api-key","a ${s}"]`],
    ['an escaped list', (s: string) => `"[\\"--token\\",\\"${s}\\"]"`],
    ['a Go argument list', (s: string) => `exec: ["--password" "${s}"]`],
    ['a header pair', (s: string) => `[ 'Authorization', 'Bearer ${s}' ]`],
    [
      'a header named twice',
      (s: string) => `authorization: [ 'Authorization', 'Bearer ${s}' ]`,
    ],
    [
      'a header with two values',
      (s: string) => `{"Authorization":["Bearer ab","Bearer ${s}"]}`,
    ],
    [
      'a secret header in a flat list',
      (s: string) => `rawHeaders: [ 'Host', 'x', 'X-Api-Key', '${s}' ]`,
    ],
    ['a Python pair', (s: string) => `data=[('password', '${s}')]`],
    // Python's byte strings: b'…'.
    [
      'a header pair of byte strings',
      (s: string) => `(b'authorization', b'Bearer ${s}')`,
    ],
    [
      'an argument list of byte strings',
      (s: string) => `[b'cli', b'--password', b'a ${s}']`,
    ],
    ['a pair of byte strings', (s: string) => `[(b'password', b'a ${s}')]`],
    [
      'a dictionary of byte strings',
      (s: string) => `{b'Authorization': b'Bearer ${s}', b'token': b'a ${s}'}`,
    ],
    [
      'a list in a dictionary of byte strings',
      (s: string) => `{b'Authorization': [b'Bearer ${s}']}`,
    ],
    // The name and the value in separate fields.
    [
      'an AWS ECS setting',
      (s: string) => `{"name":"DB_PASSWORD","value":"a ${s}"}`,
    ],
    [
      'a name and a value in escaped JSON',
      (s: string) => `{\\"name\\": \\"api-key\\", \\"value\\": \\"a ${s}\\"}`,
    ],
    [
      'a header with a name and a value',
      (s: string) => `{ name: 'Authorization', value: 'Bearer ${s}' }`,
    ],
    [
      'a name and a value with a field between them',
      (s: string) => `{"name":"DB_PASSWORD","type":"string","value":"${s}"}`,
    ],
    [
      'a Go struct with a name and a value',
      (s: string) => `{Name:DB_PASSWORD Value:${s} ValueFrom:nil}`,
    ],
    [
      'a CloudFormation parameter',
      (s: string) => `ParameterKey=DbPassword,ParameterValue=${s}`,
    ],
    [
      'a field that ends in "value"',
      (s: string) => `{"name":"db_password","default_value":"a ${s}"}`,
    ],
    [
      'a Go struct with a field that ends in "Value"',
      (s: string) => `{Key:API_KEY StringValue:${s} Type:text}`,
    ],
    ['a pair with the plain name "pass"', (s: string) => `key=pass,value=${s}`],
    ['a scheme before the value', (s: string) => `x-api-key: Bearer ${s}`],
    ['a scheme and a name', (s: string) => `auth-token: Basic pin : ${s}`],
    [
      'a scheme and a flag',
      (s: string) => `--credentials basic --password ${s}`,
    ],
    ['a scheme and a quote', (s: string) => `x-api-key: Bearer "a ${s}"`],
    [
      'byte strings inside a byte string',
      (s: string) => `b'credentials': b'{b'api_key': b'(${s}'}'`,
    ],
    [
      'a header value that starts with a written line break',
      (s: string) => `{"header":"Authorization","content":"\\nBearer ${s}"}`,
    ],
    // The plain name "pass".
    [
      'a config object with "pass"',
      (s: string) => `auth: { user: 'bot', pass: '${s}' }`,
    ],
    ['JSON with "pass"', (s: string) => `{"user":"bot","pass":"${s}"}`],
    ['a variable named PASS', (s: string) => `PASS=${s}`],
    // Shell traces (set -x) and quoting.
    [
      'a quote before the name',
      (s: string) => `+ export 'DB_PASSWORD=ab ${s}'`,
    ],
    [
      'a quote before a flag',
      (s: string) => `+ kubectl '--from-literal=password=ab ${s}'`,
    ],
    [
      'a quote inside a shell value',
      (s: string) => `+ DB_PASSWORD='ab'\\''${s}'`,
    ],
    [
      'a quote inside a shell value with spaces',
      (s: string) => `+ DB_PASSWORD='a b'\\''c ${s}'`,
    ],
    [
      'a quote inside a value quoted by Python',
      (s: string) => `DB_PASSWORD='a b'"'"'c ${s}'`,
    ],
    [
      'a quote inside a quoted assignment',
      (s: string) => `+ export 'DB_PASSWORD=a b'\\''c ${s}'`,
    ],
    ['text glued to a quoted value', (s: string) => `DB_PASSWORD='a b'${s}`],
    ['two kinds of quotes', (s: string) => `DB_PASSWORD="a b"'${s} c'`],
    [
      'JSON pasted into a string without escapes',
      (s: string) => `"credentials":"{"api_key": "a ${s}"}"`,
    ],
    ['a stray quote in a value', (s: string) => `"DB_PASSWORD=ab"${s}"`],
    [
      'a shell value with escapes',
      (s: string) => `+ DB_PASSWORD=$'ab ${s}\\n'`,
    ],
    // URL passwords that start like a port, or whose user is an email address.
    [
      'a URL password with digits and "/"',
      (s: string) => `postgres://app:12/${s}@db`,
    ],
    [
      'a URL password with digits and "?"',
      (s: string) => `postgres://app:12?${s}@db`,
    ],
    [
      'a URL password with digits and "#"',
      (s: string) => `postgres://app:12#${s}@db`,
    ],
    [
      'a URL password after an email user',
      (s: string) => `smtp://me@example.com:${s}!x@host`,
    ],
    // "::" separates a name from its value only in workflow commands.
    [
      'a workflow command',
      (s: string) => `+ echo '::set-output name=token::${s}'`,
    ],
  ])('GR-001: no part of the secret survives in %s', (_name, makeLine) => {
    const secret = fakeSecrets.password();

    expect(redact(makeLine(secret)).text).not.toContain(secret);
  });

  it('GR-001: color codes do not hide a secret', () => {
    const password = fakeSecrets.password();
    const credential = fakeSecrets.password();
    const email = fakeSecrets.email();
    const [user, host] = email.split('@') as [string, string];
    const log = [
      `${ESC}[32mDB_PASSWORD${ESC}[0m=${password}`,
      `${ESC}[1mAuthorization${ESC}(B${ESC}[m: ${ESC}[33mBearer ${credential}${ESC}[0m`,
      `Author: ${ESC}[36m${user}${ESC}[0m@${host}`,
    ].join('\n');

    expect(redact(log)).toEqual({
      text: [
        'DB_PASSWORD=[REDACTED:secret-variable]',
        'Authorization: Bearer [REDACTED:authorization-header]',
        'Author: [REDACTED:email]',
      ].join('\n'),
      counts: { 'secret-variable': 1, 'authorization-header': 1, email: 1 },
    });
  });

  it.each([
    ['a zero-width space', 0x200b],
    ['a soft hyphen', 0xad],
    ['a byte order mark', 0xfeff],
    ['a right-to-left mark', 0x200f],
    ['a variation selector', 0xfe0f],
    ['a tag character', 0xe0041],
    ['a bell', 0x07],
    ['a backspace', 0x08],
    ['a delete', 0x7f],
    ['a C1 control', 0x9f],
  ])(
    'GR-001: %s between all characters does not hide a secret',
    (_name, code) => {
      const secret = fakeSecrets.password();
      const log = [
        ...fakeSecrets.privateKeyLines(),
        fakeSecrets.githubToken(),
        fakeSecrets.githubFineGrainedToken(),
        fakeSecrets.awsAccessKey(),
        fakeSecrets.googleApiKey(),
        fakeSecrets.jwt(),
        fakeSecrets.email(),
        `Authorization: Bearer ${secret}`,
        `postgres://app:${secret}@db`,
        `DB_PASSWORD\\u001b[0m=${secret}`,
        `--password ${secret}`,
      ].join('\r\n');

      const result = redact(log.split('').join(String.fromCodePoint(code)));

      expect(result).toEqual(redact(log));
      expect(Object.values(result.counts)).toEqual([1, 2, 1, 1, 1, 1, 1, 2, 1]);
    },
  );

  it('keeps tabs, spaces and line breaks when it removes invisible characters', () => {
    const log = 'a\tb  c\r\n\n\u00a0d\ve\f\u2028f\u0085g';

    expect(redact(`\u200b${log}\u200b`).text).toBe(log);
  });

  it('GR-001: redacts every value between two field separators', () => {
    const secret = fakeSecrets.password();
    const fields = [
      'ca98bd2',
      fakeSecrets.email(),
      '2026-12-19',
      fakeSecrets.githubToken(),
      `postgres://app:${secret}@db`,
      `pass=${secret}`,
    ];

    for (const separator of ['\x1c', '\x1d', '\x1e', '\x1f']) {
      expect(redact(fields.join(separator)).text.split(separator)).toEqual([
        'ca98bd2',
        '[REDACTED:email]',
        '2026-12-19',
        '[REDACTED:github-token]',
        'postgres://app:[REDACTED:url-password]@db',
        'pass=[REDACTED:secret-variable]',
      ]);
    }
  });

  it.each([
    ['a color code', `${ESC}[0m`],
    ['an invisible character', '\u200b'],
  ])(
    'GR-001: a digit and %s do not hide the password in a URL',
    (_name, end) => {
      const secret = fakeSecrets.password();

      expect(redact(`1${end}postgres://app:${secret}@db`).text).toBe(
        '1postgres://app:[REDACTED:url-password]@db',
      );
    },
  );

  it.each([
    ['a color code', `${ESC}[0m`],
    ['an invisible character', '\u200b'],
  ])('GR-001: text after a key and %s does not hide the key', (_name, end) => {
    const log = `${fakeSecrets.awsAccessKey()}${end}A1 ${fakeSecrets.googleApiKey()}${end}a1`;

    expect(redact(log)).toEqual({
      text: '[REDACTED:aws-access-key]A1 [REDACTED:google-api-key]a1',
      counts: { 'aws-access-key': 1, 'google-api-key': 1 },
    });
  });

  // In JSON and in Python's output, a line break is two characters, and its "n" touches what
  // comes next.
  it.each([
    ['\\n', 'JSON'],
    ['\\r\\n', "Python's http.client"],
    ['\\t', 'a tab'],
    ['\\u001b[0m', 'an escaped color code'],
    ['\\u003c', "Go's escaped <"],
  ])('GR-001: redacts every kind after a written %s (%s)', (escaped) => {
    const credential = fakeSecrets.password();
    const secrets: [secret: string, text: string][] = [
      fakeSecrets.githubToken(),
      fakeSecrets.githubFineGrainedToken(),
      fakeSecrets.awsAccessKey(),
      fakeSecrets.googleApiKey(),
      fakeSecrets.jwt(),
      fakeSecrets.email(),
    ].map((secret) => [secret, secret]);
    secrets.push(
      [credential, `Authorization: Bearer ${credential}`],
      [credential, `postgres://app:${credential}@db`],
      [credential, `DB_PASSWORD=${credential}`],
      [credential, `pass=${credential}`],
      [credential, `--password ${credential}`],
    );

    for (const [secret, text] of secrets) {
      expect(redact(`{"out":"${escaped}${text}"}`).text).not.toContain(secret);
    }
    const [, key = ''] = fakeSecrets.privateKeyLines();
    const lines = fakeSecrets.privateKeyLines().with(1, key);
    expect(redact(`x${escaped}${lines.join('\\n')}`).text).not.toContain(key);
  });

  it.each([
    '\\u001b[0m',
    '\\x1b[1;32m',
    '\\x1B[0m',
    '\\033[0m',
    '\\e[0m',
    '\\u{1b}[0m',
    '\\\\u001b[0m',
    '\\u001b(B',
  ])('GR-001: the written color code %s does not hide a secret', (code) => {
    const secret = fakeSecrets.password();

    expect(redact(`DB_PASSWORD${code}=${secret}`)).toEqual({
      text: 'DB_PASSWORD=[REDACTED:secret-variable]',
      counts: { 'secret-variable': 1 },
    });
  });

  it.each([
    ['\\n', 'a written line break after a quoted value'],
    ['\\r\\n', 'a written Windows line break'],
    ['\\t', 'a written tab'],
    ['\\u003c', "Go's escaped <"],
  ])('GR-001: keeps what comes after %s (%s)', (escaped) => {
    const secret = fakeSecrets.password();
    const rest = `${escaped}Error: connection refused"}`;

    expect(redact(`{"out":"Login with password: '${secret}'${rest}`)).toEqual({
      text: `{"out":"Login with password: [REDACTED:secret-variable]${rest}`,
      counts: { 'secret-variable': 1 },
    });
  });

  it('GR-001: counts each byte string once, and keeps what comes after it', () => {
    const log = [
      `{b'Authorization': b'Bearer ${fakeSecrets.password()}', b'status': 401}`,
      `{b'Authorization': [b'Bearer ${fakeSecrets.password()}'], b'status': 401}`,
      `{b'token': b'${fakeSecrets.githubToken()}', b'secret': b''}`,
    ].join('\n');

    expect(redact(log)).toEqual({
      text: [
        "{b'Authorization': b'Bearer [REDACTED:authorization-header]', b'status': 401}",
        "{b'Authorization': [b'Bearer [REDACTED:authorization-header]'], b'status': 401}",
        "{b'token': b'[REDACTED:github-token]', b'secret': b''}",
      ].join('\n'),
      counts: { 'authorization-header': 2, 'github-token': 1 },
    });
  });

  it('GR-001: counts a name and a value in separate fields once, and keeps the fields', () => {
    const secret = fakeSecrets.password();
    const log = [
      `{"name":"db-password","value":"${secret}","type":"string"}`,
      `{"name":"x-token","value":null,"id":"a-1"}`,
      `x-api-key: Bearer ${fakeSecrets.jwt()}`,
    ].join('\n');

    expect(redact(log)).toEqual({
      text: [
        '{"name":"db-password","value":[REDACTED:secret-variable],"type":"string"}',
        '{"name":"x-token","value":null,"id":"a-1"}',
        'x-api-key: Bearer [REDACTED:jwt]',
      ].join('\n'),
      counts: { 'secret-variable': 1, jwt: 1 },
    });
  });

  it('GR-001: keeps what comes after a quoted assignment or a list', () => {
    const secret = fakeSecrets.password();
    const log = [
      `+ export 'DB_PASSWORD=ab ${secret}' && ./deploy.sh`,
      `Command '['cli', '--password', '${secret}']' returned 1`,
      `{"Authorization":["Bearer ${secret}"],"status":401}`,
    ].join('\n');

    expect(redact(log)).toEqual({
      text: [
        "+ export 'DB_PASSWORD=[REDACTED:secret-variable]' && ./deploy.sh",
        "Command '['cli', '--password', [REDACTED:secret-variable]]' returned 1",
        '{"Authorization":["Bearer [REDACTED:authorization-header]"],"status":401}',
      ].join('\n'),
      counts: { 'secret-variable': 2, 'authorization-header': 1 },
    });
  });

  it('removes color codes and terminal links, and keeps the text', () => {
    const colored = `${ESC}[1;31mError${ESC}[0m: tests failed`;
    const link = `See ${ESC}]8;;https://example.com${ESC}\\the docs${ESC}]8;;${ESC}\\`;

    expect(redact(`${colored}\n${link}`).text).toBe(
      'Error: tests failed\nSee the docs',
    );
  });

  it('FR-004: a terminal link that never ends does not swallow the next lines', () => {
    const log = `See ${ESC}]8;;https://example.com\nsecond\nthird${ESC}\\`;

    expect(redact(log).text.split('\n')).toHaveLength(3);
  });

  // The name of a missing secret stays visible only when the message says that it is missing,
  // the word has only capitals and underscores, and it comes after ": ".
  it.each([
    ['no word that says it is missing', 'Wrong secret: NPM_TOKEN'],
    ['an assignment', 'DB_PASSWORD=SUPER_SECRET_KEY'],
    ['an assignment in such a message', 'Missing variable: TOKEN=NPM_TOKEN'],
    ['the word after "="', 'Missing required secret=NPM_TOKEN'],
    ['no underscore', 'Missing required secret: PASSWORD'],
    ['a digit', 'Missing required secret: TOKEN_A1B2C3'],
    ['a dash', 'Missing required secret: MY-SECRET_TOKEN'],
    ['small letters', 'Missing required secret: npm_token'],
    ['a longer value', 'Missing required secret: NPM_TOKEN/x'],
    [
      'another field that is required',
      'required: true, password: MY_PASS_WORD',
    ],
    ['a JSON value', '{"required": true, "password": "MY_PASS_WORD"}'],
    ['a flag', 'Missing argument: --token NPM_TOKEN'],
    ['a JSON field', '{"type":"required","password": "MY_PASS_WORD"}'],
    ['a list of other things', "Wrong values: ['API_KEY', 'MY_PASS_WORD']"],
  ])(
    'GR-001: redacts a word that looks like a name after %s',
    (_name, line) => {
      expect(redact(line).counts).toEqual({ 'secret-variable': 1 });
    },
  );

  it.each([
    'user: bot, pass: 1234',
    'pass: 1234, failover: on',
    'pass: 1234 failed',
  ])(
    'GR-001: redacts a number after "pass" that is not a test count: %s',
    (line) => {
      expect(redact(line).text).not.toContain('1234');
    },
  );

  it('GR-001: redacts a number after a Java name with a secret word', () => {
    expect(redact('Config.dbPassword:12345').text).toBe(
      'Config.dbPassword:[REDACTED:secret-variable]',
    );
  });

  it('GR-001: redacts an AWS secret key through its variable name', () => {
    const secret = fakeSecrets.awsSecretKey();
    const result = redact(`AWS_SECRET_ACCESS_KEY=${secret}`);

    expect(result.text).toBe(
      'AWS_SECRET_ACCESS_KEY=[REDACTED:secret-variable]',
    );
    expect(result.counts).toEqual({ 'secret-variable': 1 });
  });

  it('GR-001: redacts email addresses', () => {
    const email = fakeSecrets.email();
    const result = redact(`Author: Jane Doe <${email}>`);

    expect(result.text).toBe('Author: Jane Doe <[REDACTED:email]>');
    expect(result.counts).toEqual({ email: 1 });
  });

  it.each([
    ['a domain with an umlaut', 'max.mustermann@bücher.example'],
    ['a local part that ends with an accent', 'josé@example.com'],
    [
      'a local part with a decomposed accent, as macOS writes it',
      'jose\u0301@example.com',
    ],
    ['an accent in the middle of the local part', 'andré.lima@example.com'],
    ['a digit outside ASCII', 'user\u0663@example.com'],
    ['another script in both parts', '用户@例子.广告'],
    ['a letter outside the BMP', '\u{20000}li@example.com'],
  ])('GR-001: redacts an email address with %s', (_name, address) => {
    expect(redact(`Author: Jane Doe <${address}>`)).toEqual({
      text: 'Author: Jane Doe <[REDACTED:email]>',
      counts: { email: 1 },
    });
  });

  it.each(['²', '¹', '\u0663', '①', 'Ⅻ', '½'])(
    'GR-001: redacts an email address followed by the number "%s"',
    (number) => {
      expect(
        redact(`Contact: jane.doe@example.com${number} for access`),
      ).toEqual({
        text: `Contact: [REDACTED:email]${number} for access`,
        counts: { email: 1 },
      });
    },
  );

  it.each([
    ['reply to élodie.dupré@exemple.fr', 'reply to [REDACTED:email]'],
    ['notify ivan@почта.рф', 'notify [REDACTED:email]'],
    ['josé%40bücher.de', '[REDACTED:email]'],
  ])('GR-001: redacts the address in "%s"', (line, text) => {
    expect(redact(line)).toEqual({ text, counts: { email: 1 } });
  });

  it.each([
    ['an ASCII address', () => fakeSecrets.email()],
    ['an address with an accent', () => 'josé@example.com'],
  ])(
    'GR-001: redacts %s whose at sign is URL-encoded, in a query string',
    (_name, makeEmail) => {
      const line = `GET /api/v1/customers?email=${encodeURIComponent(makeEmail())} 404 12ms`;

      expect(redact(line)).toEqual({
        text: 'GET /api/v1/customers?email=[REDACTED:email] 404 12ms',
        counts: { email: 1 },
      });
    },
  );

  it('GR-001: redacts an email address written with %40 as the user of a URL', () => {
    const user = encodeURIComponent(fakeSecrets.email());
    const password = fakeSecrets.password();

    expect(
      redact(`git clone https://${user}:${password}@git.example.com/shop.git`),
    ).toEqual({
      text: 'git clone https://[REDACTED:email]:[REDACTED:url-password]@git.example.com/shop.git',
      counts: { 'url-password': 1, email: 1 },
    });
  });

  it.each([
    ['alone in a message', (token: string) => `Fetching with ${token} now`],
    [
      'after a name',
      (token: string) => `remote: Invalid username or token: ${token}`,
    ],
    ['in a JSON value', (token: string) => `{"token": "${token}"}`],
    [
      'in compact JSON, as GitHub answers',
      (token: string) =>
        `{"token":"${token}","expires_at":"2026-12-25T10:00:00Z"}`,
    ],
    ['as a variable', (token: string) => `GITHUB_TOKEN=${token}`],
    [
      'after a line break written as text',
      (token: string) => `{"log":"Pushing with\\n${token}"}`,
    ],
    [
      'as the password of a URL',
      (token: string) =>
        `git clone https://x-access-token:${token}@github.com/example/shop.git`,
    ],
  ])(
    "GR-001: redacts today's GitHub installation token %s, whole and counted once",
    (_name, lineWith) => {
      const token = fakeSecrets.githubInstallationToken();

      expect(redact(lineWith(token))).toEqual({
        text: lineWith(marker('github-token')),
        counts: { 'github-token': 1 },
      });
    },
  );

  it('GR-001: keeps the more specific kind and counts each secret once', () => {
    const result = redact(
      [
        `GITHUB_TOKEN=${fakeSecrets.githubToken()}`,
        `Authorization: Bearer ${fakeSecrets.jwt()}`,
        `https://x-access-token:${fakeSecrets.githubToken()}@github.com/org/repo`,
        `{"Authorization":["Bearer ${fakeSecrets.jwt()}"],"status":401}`,
      ].join('\n'),
    );

    expect(result.text).toBe(
      [
        'GITHUB_TOKEN=[REDACTED:github-token]',
        'Authorization: Bearer [REDACTED:jwt]',
        'https://x-access-token:[REDACTED:github-token]@github.com/org/repo',
        '{"Authorization":["Bearer [REDACTED:jwt]"],"status":401}',
      ].join('\n'),
    );
    expect(result.counts).toEqual({ 'github-token': 2, jwt: 2 });
  });

  it.each([
    ['an SSH remote', 'git@github.com: Permission denied (publickey).'],
    ['a scoped package version', 'added @types/node@24.19.4'],
    ['an action reference', 'Run actions/checkout@v4'],
    ['a URL without credentials', 'GET https://registry.npmjs.org/zod 200'],
    ['a database URL with a port', 'postgres://localhost:5432/app'],
    [
      'a sentence about tokens',
      'Error: the token expired, please log in again',
    ],
    ['a header named without a value', 'Authorization header missing'],
    ['a path to a token file', 'Reading --token-file=/tmp/token'],
    ['the name of a secret', 'SECRET_NAME=prod-db-credentials'],
    ['a type annotation in a compile error', 'src/db.ts(4,3): secret: string'],
    // The model must see these: a missing secret is often the cause of the failure.
    ['a missing secret', 'Error: DB_PASSWORD: undefined'],
    ['a secret GitHub already masked', 'NPM_TOKEN: ***'],
    ['an empty secret', 'API_KEY=""'],
    ['a missing secret before a written \\n', '{"out":"TOKEN=null\\nDone"}'],
    ['an empty secret in escaped JSON', '{\\"token\\":\\"\\"}'],
    ['a null secret in compact JSON', '{"password":null,"user":"bob"}'],
    [
      'the name of a missing secret',
      'Error: Missing required secret: NPM_TOKEN',
    ],
    ['a list of missing secrets', 'Missing secrets: NPM_TOKEN, DB_PASSWORD'],
    ['a missing secret in JSON', '{"msg":"Missing secret: NPM_TOKEN"}'],
    ['a secret that is not set', 'Error: secret: NPM_TOKEN is not set'],
    ['a secret that is required', 'Error: secret: NPM_TOKEN is required'],
    ['a quoted name that is not set', 'secret: "NPM_TOKEN" is not set'],
    ['a quoted name that is missing', "Missing required secret: 'NPM_TOKEN'"],
    [
      'a Python list of missing variables',
      "Missing variables: ['NPM_TOKEN', 'DB_PASSWORD']",
    ],
    // File names and line numbers are the clue the model needs most.
    [
      'a file name with a line number',
      'src/auth/token.ts:12:5 - error TS2322: wrong type',
    ],
    ['a Go file with a line number', '    password_test.go:42: got 1, want 2'],
    ['a stack frame', '    at check (/app/src/secret.js:10:3)'],
    [
      'a pytest test name',
      'FAILED tests/test_token.py::test_refresh - AssertionError',
    ],
    ['a Rust test name', 'test auth::token::tests::refresh ... FAILED'],
    [
      'a Maven line number',
      '[ERROR]   TokenServiceTest.rejectsExpired:42 expected: <a>',
    ],
    [
      'a Maven line number after a package and before a call',
      'com.example.TokenServiceTest.rejectsExpired:42->check:7 Wrong',
    ],
    ['the line after a label', 'Missing credentials:\nRun npm login first'],
    ['the working folder', 'PWD=/home/runner/work/shop'],
    ['the previous folder', 'OLDPWD=/home/runner'],
    ['words that contain "pass"', 'tests passed: 12, bypass=on, compass: x'],
    ['a Go test that passes', '--- PASS: TestRefresh (0.00s)'],
    ['a pass rate', 'pass-rate: 90%, pass_count=12'],
    ['an empty value field', '{"name":"x-token","value":"","id":"a-1"}'],
    ['a test count', 'pass: 12, fail: 3'],
    ['a test count at the end', 'tests=15 failed=3 pass=12'],
    ['a test count in JSON', '{"pass":12,"skipped":0}'],
    ['a list of test results', "expected one of ['pass', 'fail']"],
    ['a list of fields', "required fields: 'password', 'email'"],
    ['the quoted name of a flag', "option '--password' is required"],
    ['other keys', 'cache-key: node-24, primary_key=id, key: value'],
    [
      'a password read from stdin',
      'docker login --password-stdin ghcr.io -u bot',
    ],
    [
      'a registry URL with a port and a scope',
      'GET http://localhost:4873/@types/node 200',
    ],
    [
      'a registry URL with a digit right before it',
      '200http://localhost:4873/@types/node',
    ],
    [
      'a URL with a port, before a package scope in compact JSON',
      '{"url":"redis://localhost:6379","pkg":"@types/node"}',
    ],
    [
      'a URL with a port and a path, before a scope in compact JSON',
      '[{"url":"postgres://localhost:5432/app"},{"pkg":"@types/node"}]',
    ],
  ])('GR-001: leaves %s alone', (_name, line) => {
    expect(redact(line)).toEqual({ text: line, counts: {} });
  });
});

describe('redact: values after ::add-mask::', () => {
  const MASK = marker('masked-value');

  // "§" is the value. After "→" is what redaction shows, when more than the value goes.
  it.each([
    "+ echo '::add-mask::§' && npm test",
    '##[group]Run echo "::add-mask::§" && npm test -- --ci "a b"',
    'Run echo "::add-mask::§";npm test',
    "+ bash -c 'echo ::add-mask::§' && npm test",
    `{"run":"echo \\"it's on\\"; echo ::add-mask::§","code":1}`,
    `{"run":"Let's go; echo ::add-mask::§","code":1}`,
    'echo " ::add-mask::§" && npm test',
    '{"run":"echo \\"::add-mask::§\\" && npm test"}',
    '{"run":"echo \\u0022::add-mask::§\\u0022 \\u0026\\u0026 npm test"}',
    '::Add-Mask::§',
    '+ echo "##[ADD-mask]§" && npm test',
    // No quote is open before the command, or it never closes.
    '+ echo ::add-mask::§ && npm test → + echo ::add-mask::§',
    `+ echo "a" 'b c' ::add-mask::§ "d" e → + echo "a" 'b c' ::add-mask::§`,
    'echo "a" " b " ::add-mask::§ "d" e → echo "a" " b " ::add-mask::§',
    'echo "::add-mask::§ and → echo "::add-mask::§',
    // The quote closes before the value, and the shell joins the two.
    'Run echo "::add-mask::"§ && npm "test" x → Run echo "::add-mask::§',
  ])('GR-001: redacts any value in %s', (example) => {
    const [line = '', shown = line] = example.split(' → ');
    const S = fakeSecrets.password();
    for (const value of [
      // An apostrophe between two letters closes nothing, also inside single quotes.
      `${S} it's ${S}`,
      '$NPM_TOKEN',
      'none of your business',
      '*** and more',
      '[REDACTED:jwt] and more',
      'bot@example.com and more',
      `postgres://app:${S}@db/x`,
      S.repeat(100), // As long as a kubeconfig in base64.
    ]) {
      const log = `${line.replace('§', () => value)}\nnext line`;
      const { text, counts } = redact(log);
      expect(text).toBe(`${shown.replace('§', MASK)}\nnext line`);
      expect(counts['masked-value']).toBe(1);
    }
  });

  it.each(['DB_PASSWORD=Xy12 x', 'Authorization: Bearer X'])(
    'GR-001: hides "%s" whole, with the name',
    (value) => {
      expect(redact(`::add-mask::${value}`).text).toBe(`::add-mask::${MASK}`);
    },
  );

  it.each(['***', 'undefined', 'null', 'none', 'true', '', ' '])(
    'GR-001: keeps "%s" when it is the whole value',
    (value) => {
      const log = [
        `::add-mask::${value}`,
        `##[add-mask]${value}`,
        `+ echo "::add-mask::${value}" && npm test`,
        `{"run":"echo \\u0022::add-mask::${value}\\u0022"}`,
      ].join('\r\n');

      expect(redact(log)).toEqual({ text: log, counts: {} });
    },
  );
});

describe('redact: JSON escapes', () => {
  /** Writes these characters of a line as escapes, each after `slashes`. */
  const encoder =
    (characters: string, slashes: string, upperCase = false) =>
    (line: string) =>
      Array.from(line, (c) => {
        if (!characters.includes(c)) return c;
        const hex = c.charCodeAt(0).toString(16);
        return `${slashes}${c === '/' ? c : `u00${upperCase ? hex.toUpperCase() : hex}`}`;
      }).join('');
  const ENCODERS = [
    ['Gson', encoder("=&'>", '\\')],
    ['System.Text.Json', encoder('"&\'>', '\\', true)],
    ["PHP's json_encode", encoder('/', '\\')],
    ['an encoder of every character', encoder('"&\'=>/', '\\')],
    ['an encoder of JSON inside JSON', encoder('"&\'=>/', '\\\\', true)],
    ['three encoders', encoder('"&\'=>/', '\\\\\\\\')],
  ] as const;

  const S = fakeSecrets.password();
  const TOKEN = fakeSecrets.githubInstallationToken();
  const LINES = [
    `GET https://api.example.com/v1?base=EUR&api_key=${S}`,
    `{"args":["--password=${S}","--verbose"]}`,
    `{"username":"bot","password":"a ${S}","port":8080}`,
    `{'password': 'a ${S}', 'port': 8080}`,
    `mysql://root:${S}@db:3306/app`,
    `"password" => "a ${S}", "port" => 1`,
    `curl -H "Authorization: Bearer ${S}" https://api.example.com`,
    `-H 'Authorization: Bearer ${S}' -v`,
    `{"Authorization":["Bearer ${S}"],"status":401}`,
    `{"name":"DB_PASSWORD","value":"a ${S}"}`,
    `spawnargs: [ '--password', 'a ${S}' ]`,
    `+ export 'DB_PASSWORD=ab ${S}' && ./deploy.sh`,
    `+ DB_PASSWORD='a b'\\''c ${S}' ./deploy.sh`,
    `DB_PASSWORD='a b'"'"'c ${S}' ./deploy.sh`,
    `TOKEN=${TOKEN}&x=1`,
    `user=${fakeSecrets.email()}&x=1`,
    'user=用户@例子.广告&x=1',
    `{"id":"${fakeSecrets.awsAccessKey()}","to":"${fakeSecrets.email()}","password":"a ${S}"}`,
    `PASSWORD=${fakeSecrets.awsAccessKey()}-${S} ${fakeSecrets.email()}`,
    `PASS="${S}" token="${fakeSecrets.githubToken()}" api_key:=x "a""--from-literal=token=a b" c`,
    `['Authorization', 'Bearer ${S}'] "a","--api-key","b c" "Authorization=Bearer x y" d`,
    `{"Authorization":["Bearer ${fakeSecrets.githubToken()}"],"Authorization":"Bearer ${S}","x":1}`,
    `ParameterKey=DbPassword,ParameterValue=${S} A_TOKEN="a""b c" https://a:b,https://bot:c@db ::set-output name=token::x`,
    `"token=a "b": "${S}" password=a> b c`,
    `password=a => ${S}`,
    `'x "a" ::add-mask::${S}' "x 'c' d ::add-mask::y" z`,
    `"it's ::add-mask::${S}" z " b " ::add-mask::x "d" e`,
    `echo x>"::add-mask::${S}" y>"::add-mask::${fakeSecrets.email()}" "::add-mask::***"}"&z`,
    `'{"header":"Authorization: Bearer ${S}"}' "x"`,
    `echo "::add-mask::a ${S}" && npm test`,
    `echo "::add-mask::user:"; DB_PASSWORD="$${S}" ./deploy`,
    `echo "::add-mask::user\\"; DB_PASSWORD="$${S}" ./deploy`,
    `echo "::add-mask::user"x; DB_PASSWORD="$${S}" ./deploy`,
    // What a plain line shows stays visible too.
    'DB_PASSWORD=undefined',
    'DB_PASSWORD="undefined"&x=1',
    "TOKEN='***' API_KEY=''",
    '{"password":null,"token":""}',
    "PWD='/home/runner/work' OLDPWD=/home",
    '{"url":"redis://localhost:6379","pkg":"@types/node"}',
    'GET http://localhost:4873/@types/node 200',
    "Missing required secret: 'NPM_TOKEN'",
    'user=git@github.com:acme/widgets.git',
    '{"pass":12,"fail":3} "TokenServiceTest.rejects:42->run" "missing token: \'NPM_TOKEN\'"',
    "required: ['DB_TOKEN', 'NPM_TOKEN'] --password & x",
    '{"name":"x-api-key","value":""} Authorization: "Bearer" token=>',
  ];

  // Next to characters that a pattern could take for a part of the value: Ģ is U+0122, " is U+0022.
  it.each(ENCODERS)(
    'GR-001: a line from %s hides and shows the same as its plain form',
    (_name, encode) => {
      const random = seededRandom(26);
      const near = () => Array.from('é²日½ßĢ٣x')[random(8)] ?? '';
      for (const line of LINES.flatMap((line) => [line, line, line])) {
        const value = fakeSecrets.password();
        const example = `${near()} ${line.replace(S, () => near() + value + near())}`;
        const plain = redact(example);
        expect(plain.text).not.toContain(value);
        expect(redact(encode(example))).toEqual({
          text: encode(plain.text),
          counts: plain.counts,
        });
      }
    },
  );

  // After "→" is what redaction shows, with "¤" for the marker. A "$" shows a swallowed name.
  it.each([
    'A_TOKEN="ab\\u0027" B_TOKEN="$§" → A_TOKEN=¤ B_TOKEN=¤',
    "A_TOKEN='ab\\u0022' B_TOKEN='$§' → A_TOKEN=¤ B_TOKEN=¤",
    '{"a":"A_TOKEN=\\u0022ab\\u0027\\u0022","b":"--pass \\u0022$§\\u0022"} → {"a":"A_TOKEN=¤","b":"--pass ¤"}',
    // The shell's 'ab'\''', 'ab'"'"' c' and 'ab'\''"', and "ab'\""
    'A_TOKEN=\\u0027ab\\u0027\\\\\\u0027\\u0027\\u0027 B_TOKEN=\\u0027$§\\u0027 → A_TOKEN=¤ B_TOKEN=¤',
    'A_TOKEN=\\u0027ab\\u0027\\"\\u0027\\"\\u0027 $§\\u0027 x → A_TOKEN=¤ x',
    'A_TOKEN=\\u0027ab"\\u0027"\\u0027"\\u0027 b\\u0027 c → A_TOKEN=¤',
    'A_TOKEN=\\u0027ab\\u0027\\\\\\u0027\\u0027\\u0022\\u0027 B_TOKEN=\\u0027$§\\u0027 → A_TOKEN=¤ B_TOKEN=¤',
    'A_TOKEN=\\u0022ab\\u0027\\\\\\u0022\\u0022; B_TOKEN=\\u0022$§\\u0022 → A_TOKEN=¤; B_TOKEN=¤',
    // Python's 'ab\'\'' and the shell's ab\' look the same. A program did not escape: '"'$…'
    'A_TOKEN=\\u0027ab\\\\\\u0027\\\\\\u0027\\u0027 B_TOKEN=\\u0027$§\\u0027 → A_TOKEN=¤',
    'A_TOKEN=\\u0027ab\\\\\\u0027\\\\\\u0027\\u0027~§\\u0027 x → A_TOKEN=¤',
    'echo \\u0027::add-mask::ab\\\\\\u0027\\\\\\u0027\\u0027, §\\u0027 x → echo \\u0027::add-mask::[REDACTED:masked-value]',
    '-H \\u0027Authorization: Bearer ab\\\\\\u0027\\\\\\u0027\\u0027; §\\u0027 x → -H \\u0027Authorization: Bearer [REDACTED:authorization-header]',
    'A_TOKEN=\\u0022ab\\\\\\u0022\\\\\\u0022\\u0022 B_TOKEN=\\u0022$§\\u0022 → A_TOKEN=¤ B_TOKEN=¤',
    'A_TOKEN=\\u0027\\u0022\\u0027$§\\u0027 x → A_TOKEN=¤ x',
    'A_TOKEN=\\u0027ab\\u0027\\u0022\\u0027\\u0022\\u0027\\u0022\\u0027 B_TOKEN=\\u0027$§\\u0027 → A_TOKEN=¤',
    'A_TOKEN=\\u0022\\\\u0022 $§\\u0022 x → A_TOKEN=¤ x',
    'password: "\\u0027"\\u0027"password":$§ → password: ¤\\u0027"password":¤',
    '{"password":"ab\\u0027","port":8080} → {"password":¤,"port":8080}',
    // An escaped quote inside the value does not end it.
    'password: "a\\u0022 $§", port: 1 → password: ¤, port: 1',
    "password: 'a\\u0027 $§', port: 1 → password: ¤, port: 1",
    'password: \\"a\\\\u0022 $§\\", port: 1 → password: ¤, port: 1',
    '{"password":"\\u0022"} → {"password":¤}',
    '{"b":"{\\"a\\":\\"password=\\\\u0022§\\\\\\\\\\\\u0022\\\\u0027\\\\u0022\\"}"} → {"b":"{\\"a\\":\\"password=¤\\"}"}',
    'api_key\\u003d:§ --password \\\\\\u0026§ pass: \\\\\\u003e§ → api_key\\u003d:¤ --password ¤ pass: ¤',
    '"a\\u0022 ghp_§§" → "a\\u0022 [REDACTED:github-token]"',
    '-H \\u0027Authorization: Bearer \\u0027\\u0022\\u0027 $§ → -H \\u0027Authorization: Bearer [REDACTED:authorization-header]',
    'https://bot:Xy12::add-mask::x@db → https://bot:[REDACTED:url-password]@db',
    // Today's GitHub token, after an escape that ends in a letter or a digit.
    ...'\\u003D \\u003d \\u003A \\u002B \\u003C \\\\u003D %3D %3d %3A'
      .split(' ')
      .map((c) => `?a${c}${TOKEN}&b → ?a${c}[REDACTED:github-token]&b`),
    // A masked value of a known kind keeps it, and counts once.
    '::add-mask::ghp_§§\n+ echo "::add-mask::ghp_§§" && ls → ::add-mask::[REDACTED:github-token]\n+ echo "::add-mask::[REDACTED:github-token]" && ls',
    `::add-mask::${TOKEN}\n+ echo "::add-mask::${TOKEN}" && ls → ::add-mask::[REDACTED:github-token]\n+ echo "::add-mask::[REDACTED:github-token]" && ls`,
    `::add-mask::${fakeSecrets.jwt()}\n+ echo "::add-mask::${fakeSecrets.jwt()}" && ls → ::add-mask::[REDACTED:jwt]\n+ echo "::add-mask::[REDACTED:jwt]" && ls`,
    `::add-mask::${fakeSecrets.email()}\n+ echo "::add-mask::${fakeSecrets.email()}" && ls → ::add-mask::[REDACTED:email]\n+ echo "::add-mask::[REDACTED:email]" && ls`,
    // A quote that the shell writes inside a masked value, and what can follow the closing one.
    "echo '::add-mask::'\\'' §' && ls → echo '::add-mask::[REDACTED:masked-value]",
    "echo '::add-mask::null'\\'' §' && ls → echo '::add-mask::[REDACTED:masked-value]' && ls",
    `echo '::add-mask::'"'"', §' && ls → echo '::add-mask::[REDACTED:masked-value]`,
    'echo \\u0027::add-mask::null\\u0027\\"\\u0027\\"\\u0027 §\\u0027 x → echo \\u0027::add-mask::[REDACTED:masked-value]\\u0027 x',
    `echo "::add-mask::a:"; echo '::add-mask::'"'"'§' → echo "::add-mask::[REDACTED:masked-value]::add-mask::[REDACTED:masked-value]`,
    'echo "::add-mask::§">>out.txt → echo "::add-mask::[REDACTED:masked-value]">>out.txt',
    'echo "::add-mask::ghp_§§". → echo "::add-mask::[REDACTED:github-token]".',
    "echo '::add-mask::DB_PASSWORD=Xy12 x' && ls → echo '::add-mask::[REDACTED:masked-value]' && ls",
    "echo '::add-mask::Authorization: Bearer X' && ls → echo '::add-mask::[REDACTED:masked-value]' && ls",
  ])('GR-001: finds where the value ends in %s', (example) => {
    const [line = '', shown = ''] = example.split(' → ');
    const { text, counts } = redact(line.replaceAll('§', S));
    const markers = shown.split(/¤|REDACTED/).length - 1;
    expect(text).toBe(shown.replaceAll('¤', marker('secret-variable')));
    expect(Object.values(counts).reduce((a, b) => a + b)).toBe(markers);
  });

  it('GR-001: hides a value that starts with any punctuation, in JSON inside JSON', () => {
    // As a whole encoder does, which writes any other quote as \" and a backslash as \\.
    const encoders = ['', "=&'>", '/', '"&\'>'].map(
      (characters) => (line: string) =>
        Array.from(line, (c) =>
          characters.includes(c)
            ? encoder(c, '\\')(c)
            : JSON.stringify(c).slice(1, -1),
        ).join(''),
    );
    const pairs = encoders.flatMap((a) => encoders.map((b) => [a, b] as const));
    for (const [inner, outer] of pairs) {
      for (const start of '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~') {
        const quote = start === '"' ? "'" : '"';
        for (const before of ['', 'A_TOKEN=ab ', 'A_TOKEN="" ']) {
          const value = quote + start + S + quote;
          const line = inner(`${before}B_TOKEN=${value} --password ${value}`);
          const log = `{"a":"${outer(`{"a":"${line}"}`)}"}`;
          expect(redact(log).text).not.toContain(S);
        }
      }
    }
  });
});

describe('redact', () => {
  it.each([
    ['github-token', fakeSecrets.githubToken],
    ['github-token', () => fakeSecrets.githubToken('ghs')],
    ['github-token', fakeSecrets.githubFineGrainedToken],
    ['github-token', fakeSecrets.githubInstallationToken],
    ['aws-access-key', fakeSecrets.awsAccessKey],
    ['google-api-key', fakeSecrets.googleApiKey],
    ['jwt', fakeSecrets.jwt],
  ])(
    'GR-001: replaces a %s with a marker that names its kind',
    (kind, makeSecret) => {
      const secret = makeSecret();
      const result = redact(`${TIMESTAMP} Calling the API with ${secret} now`);

      expect(result.text).toBe(
        `${TIMESTAMP} Calling the API with [REDACTED:${kind}] now`,
      );
      expect(result.text).not.toContain(secret);
      expect(result.counts).toEqual({ [kind]: 1 });
    },
  );

  it('GR-001: redacts a token that follows a dash in a word', () => {
    const result = redact(`session-${fakeSecrets.jwt()}`);

    expect(result).toEqual({
      text: 'session-[REDACTED:jwt]',
      counts: { jwt: 1 },
    });
  });

  it('GR-001: counts every secret, also when two share a line', () => {
    const result = redact(
      `a=${fakeSecrets.githubToken()} b=${fakeSecrets.githubToken()}`,
    );

    expect(result.text).toBe(
      'a=[REDACTED:github-token] b=[REDACTED:github-token]',
    );
    expect(result.counts).toEqual({ 'github-token': 2 });
  });

  it('GR-001, FR-004: turns each line of a private key into a marker', () => {
    const keyLines = fakeSecrets.privateKeyLines();
    const log = [
      'Writing deploy key',
      ...keyLines.map((line) => `${TIMESTAMP} ${line}`),
      'Done',
    ];

    const result = redact(log.join('\n'));
    const lines = result.text.split('\n');

    expect(lines).toHaveLength(log.length);
    expect(lines[0]).toBe('Writing deploy key');
    expect(lines[1]).toBe(`${TIMESTAMP} [REDACTED:private-key]`);
    expect(
      lines.slice(2, -1).every((line) => line === '[REDACTED:private-key]'),
    ).toBe(true);
    expect(lines.at(-1)).toBe('Done');
    expect(result.counts).toEqual({ 'private-key': 1 });
  });

  it('GR-001: redacts a private key written on one line, as in a JSON file', () => {
    const escapedKey = fakeSecrets.privateKeyLines().join('\\n');
    const result = redact(
      `{"type": "service_account", "private_key": "${escapedKey}"}`,
    );

    expect(result.text).toBe(
      '{"type": "service_account", "private_key": "[REDACTED:private-key]"}',
    );
    expect(result.counts).toEqual({ 'private-key': 1 });
  });

  it('GR-001: redacts a private key that is cut off, up to the end of the log', () => {
    const keyLines = fakeSecrets.privateKeyLines().slice(0, -1);
    const result = redact(['Start', ...keyLines].join('\n'));
    const lines = result.text.split('\n');

    expect(lines).toHaveLength(keyLines.length + 1);
    expect(
      lines.slice(1).every((line) => line === '[REDACTED:private-key]'),
    ).toBe(true);
  });

  it('FR-004: never changes the number of lines', () => {
    const log = [
      `${TIMESTAMP} token: ${fakeSecrets.githubToken()}`,
      ...fakeSecrets.privateKeyLines(),
      `${TIMESTAMP} Authorization uses ${fakeSecrets.jwt()}`,
      '',
      `${TIMESTAMP} key ${fakeSecrets.awsAccessKey()} and ${fakeSecrets.googleApiKey()}`,
    ].join('\r\n');

    const result = redact(log);

    expect(result.text.split('\r\n')).toHaveLength(log.split('\r\n').length);
  });

  it.each([
    [
      'a commit hash',
      'HEAD is now at 3f786850e387550fdab836ed7e6dc881de23001b Fix tests',
    ],
    ['a UUID', 'Run id: 123e4567-e89b-42d3-a456-426614174000'],
    [
      'base64 output',
      'Uploaded chunk: aGVsbG8gd29ybGQsIHRoaXMgaXMgbm90IGEgc2VjcmV0Lg==',
    ],
    [
      'a token prefix with no token',
      'Set GITHUB_TOKEN to a ghp_ or github_pat_ token',
    ],
    [
      'a word that contains "ghs_"',
      'tests/test_weighs_items_correctly_when_cart_is_full.py::test_x',
    ],
    [
      'a name that contains "ghs_"',
      'Run laughs_and_highs_of_the.quarterly-report_generation_job',
    ],
    ['a short AKIA word', 'AKIAWORD is not a key'],
    ['a public key', '-----BEGIN PUBLIC KEY----- (public keys are not secret)'],
    ['a certificate', '-----BEGIN CERTIFICATE-----'],
  ])('GR-001: leaves %s alone', (_name, line) => {
    expect(redact(line)).toEqual({ text: line, counts: {} });
  });
});

// A log is untrusted: the tests of a pull request can print anything into it. Each of these
// shapes once made a pattern scan a long word again from every position in it, so the time
// grew with the square of the word's length, and 1 MB took minutes.
describe('redact: hostile logs', () => {
  it.each([
    // url-password: every "a" after a "." or "-" could start a URL scheme.
    'a.',
    'a-',
    // secret-variable: every "password" could be the secret word in a variable name.
    'password',
    // jwt: every "eyJ" after a "-" could start a token.
    'eyJ-',
    // url-password: every URL could have a password that ends much later.
    'x://u:',
    // email: every letter outside ASCII, and every "%40", could start an address.
    'é',
    'a%40',
    // JSON escapes: every backslash could start one.
    '\\',
    '\\/',
    '\\u003d',
    // masked-value: every command looks for a quote before it.
    '"a ::add-mask::" ',
  ])(
    'NFR-001: redacts 1 MB of "%s" repeated, with no space, in under a second',
    (unit) => {
      const word = unit.repeat(1_000_000 / unit.length);

      const startedAt = performance.now();
      const result = redact(word);
      const elapsedMs = performance.now() - startedAt;

      expect(result).toEqual({ text: word, counts: {} });
      expect(elapsedMs).toBeLessThan(1_000);
    },
  );

  // Every mask command looks for a quote. An escaped quote must not slow down the other lines. The
  // limit is the time of plain secrets, not a fixed one, because other tests run at the same time.
  it.each([
    "it's ::add-mask::",
    "::add-mask::##[add-mask]##[add-mask]\\a'a=::add-mask::##[add-mask]",
    'pass=x\n',
    '=\\u0022##[add-mask]',
    '\\u0022::add-mask::',
    `${'\\\\\\\\u0022x'.repeat(12)}::add-mask::`,
    `A_TOKEN=\\u0022${'\\\\'.repeat(9_000)}`,
  ])('NFR-001: escapes do not slow down 300 KB of "%s"', (unit) => {
    const timeOf = (firstLine: string, text: string) => {
      const log = firstLine + text.repeat(300_000 / text.length);
      const startedAt = performance.now();
      redact(log);
      return performance.now() - startedAt;
    };
    const plain = [1, 2, 3].map(() => timeOf('', 'pass=x\n'));
    const escaped = [1, 2, 3].map(() => timeOf('x \\u0022 \\\\u0022\n', unit));
    expect(Math.min(...escaped)).toBeLessThan(2 * Math.min(...plain));
  });

  // V8 runs out of backtracking stack when a repeat like {36,} runs over a few megabytes. So
  // these words, well under the 50 MB limit, once made redaction fail, and the log was refused.
  it.each([
    ['ghp_', 'github-token'],
    ['ghs_', 'github-token'],
    ['github_pat_', 'github-token'],
    ['eyJ', undefined],
    ['eyJhbGciOiJ.eyJ', undefined],
  ] as const)(
    'FR-002: redacts a 6 MB word that starts with "%s", instead of failing',
    (prefix, kind) => {
      const word = prefix + 'a'.repeat(6_000_000);

      expect(redact(word)).toEqual(
        kind === undefined
          ? { text: word, counts: {} }
          : { text: marker(kind), counts: { [kind]: 1 } },
      );
    },
  );

  // The same happens to a class that can match one or two code units, as [\p{L}] does with the u
  // flag, on text outside Latin-1.
  it.each([
    ['Greek letters', 'α'],
    ['letters and combining accents', 'e\u0301'],
    ['digits outside ASCII', '\u0663'],
    ['letters outside the BMP', '\u{20000}'],
  ])('FR-002: redacts a 6 MB word of %s, instead of failing', (_name, unit) => {
    const word = unit.repeat(6_000_000 / unit.length);

    expect(redact(`${word}@example.com`)).toEqual({
      text: marker('email'),
      counts: { email: 1 },
    });
  });
});

// Over generated tokens and addresses, each in one of the contexts where logs print them.
describe('redact: generated GitHub tokens and email addresses', () => {
  type Random = ReturnType<typeof seededRandom>;
  const pick = (random: Random, from: string) =>
    from[random(from.length)] ?? '';
  const some = (random: Random, from: string, min: number, max: number) =>
    Array.from({ length: min + random(max - min + 1) }, () =>
      pick(random, from),
    ).join('');
  const DIGITS = '0123456789';
  const ALPHANUMERIC = `ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz${DIGITS}`;
  const BASE64URL = `${ALPHANUMERIC}-_`;
  const LETTERS =
    'abcdefghijklmnopqrstuvwxyzéèüöñçåøабвгдежзийклмнопрстуфхцчшщыэюя';
  const base64url = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');

  function installationToken(random: Random) {
    const appId = pick(random, '123456789') + some(random, DIGITS, 0, 9);
    const claims = Object.fromEntries(
      Array.from({ length: 1 + random(4) }, () => [
        some(random, LETTERS, 2, 8),
        random(2) === 0 ? random(1_000_000_000) : some(random, LETTERS, 1, 20),
      ]),
    );
    // Some signatures end in "-" or "_", the base64url characters that a pattern can stop at.
    const signature =
      some(random, BASE64URL, 42, 341) +
      (random(3) === 0 ? pick(random, '-_') : pick(random, ALPHANUMERIC));
    const header = base64url({ alg: 'RS256', typ: 'JWT' });
    return `ghs_${appId}_${header}.${base64url(claims)}.${signature}`;
  }

  function email(random: Random) {
    const word = () => some(random, `${LETTERS}${DIGITS}`, 1, 10);
    const local = random(2) === 0 ? word() : `${word()}.${word()}`;
    const labels = Array.from({ length: 1 + random(2) }, word).join('.');
    const topLevel = some(random, LETTERS, 2, 6);
    return `${local}${random(2) === 0 ? '@' : '%40'}${labels}.${topLevel}`;
  }

  const TOKEN_CONTEXTS = [
    (token: string) => `Pushing with ${token} now`,
    (token: string) => `token: ${token}`,
    (token: string) => `GITHUB_TOKEN=${token}`,
    (token: string) =>
      `{"token":"${token}","expires_at":"2026-12-25T10:00:00Z"}`,
    (token: string) =>
      `https://x-access-token:${token}@github.com/acme/widgets.git`,
  ];
  const EMAIL_CONTEXTS = [
    (address: string) => `commit by <${address}>`,
    (address: string) => `Notify ${address} now`,
    (address: string) => `?email=${address}&page=2`,
    (address: string) => `{"author":"${address}","sha":"abc123"}`,
  ];

  it('GR-001: redacts each of 300 to exactly its context, with one marker of its kind', () => {
    const random = seededRandom(25);
    const failures: string[] = [];

    for (let n = 0; n < 300; n++) {
      const [kind, value, contexts] =
        random(2) === 0
          ? ([
              'github-token',
              random(3) === 0
                ? `ghs_${some(random, ALPHANUMERIC, 36, 40)}`
                : installationToken(random),
              TOKEN_CONTEXTS,
            ] as const)
          : (['email', email(random), EMAIL_CONTEXTS] as const);
      const context = contexts[random(contexts.length)] ?? String;
      const expected = { text: context(marker(kind)), counts: { [kind]: 1 } };

      const result = redact(context(value));

      if (JSON.stringify(result) !== JSON.stringify(expected)) {
        failures.push(`${context(value)} -> ${result.text}`);
      }
    }

    expect(failures).toEqual([]);
  });
});

describe('removeHiddenCharacters', () => {
  it('removes color codes and invisible characters, and keeps spaces and line breaks', () => {
    expect(
      removeHiddenCharacters(
        '\x1b[31mer\u200Bror\x1b[0m \\u001b[0m\ttwo\nlines',
      ),
    ).toBe('error \ttwo\nlines');
    expect(removeHiddenCharacters('\u26A0\uFE0F warning')).toBe(
      '\u26A0 warning',
    );
  });

  it('is what redact does first, so a search text and a log are cleaned alike', () => {
    const dirty = 'a\u200B\x1b[1mb\x1b[0m\u00AD';
    expect(redact(dirty).text).toBe(removeHiddenCharacters(dirty));
  });
});

describe('redact: a text over 100 MB', () => {
  const MAX_BYTES = 100 * 1024 * 1024;
  const TOO_LARGE = /^RedactionError: .* larger than 100 MB/;

  /** How many bytes redaction shows, or why it refused the text. */
  function outcomeOf(text: string): unknown {
    try {
      return Buffer.byteLength(redact(text).text);
    } catch (error) {
      return String(error);
    }
  }

  // Each `é` is one character and two bytes, so a limit in characters would accept twice as much.
  it.each([
    ['no secret', '', ''],
    [
      'a secret that a pattern finds',
      'pwd=x\n',
      'pwd=[REDACTED:secret-variable]\n',
    ],
    [
      'a copy of a value',
      'pwd=Xy9kQ2mB\nXy9kQ2mB\n',
      'pwd=[REDACTED:secret-variable]\n[REDACTED:secret-variable]\n',
    ],
  ])(
    'spec 002, FR-011: with %s, accepts 100 MB and refuses one byte more',
    (_, secrets, shown) => {
      const room = MAX_BYTES - shown.length;
      const text = `${secrets}${'é'.repeat(Math.floor(room / 2))}${'.'.repeat(room % 2)}`;

      expect(outcomeOf(text)).toBe(MAX_BYTES);
      expect(outcomeOf(`${text}.`)).toMatch(TOO_LARGE);
    },
    60_000,
  );

  it('spec 002, FR-011: does not count the part of the text that a step has not read yet', () => {
    // The markers of the first key are longer than its lines, while the second key is still to come.
    const [begin = ''] = fakeSecrets.privateKeyLines();
    const end = begin.replace('BEGIN', 'END');
    const keys = `${begin}${'\nx'.repeat(10)}\n${end}\n${begin}\n`;
    const text = keys + 'é'.repeat((MAX_BYTES - keys.length) / 2);

    const lines = Array<string>(14).fill(marker('private-key'));
    expect(outcomeOf(text)).toBe(lines.join('\n').length);
  }, 60_000);

  it('spec 002, FR-011: refuses a text that only one step makes too large', () => {
    // The passwords of the URLs are hidden first, and then the whole value that holds them.
    const urls = 'a://b:c@d '.repeat(4_000_000);

    expect(outcomeOf(`password="${urls}"`)).toMatch(TOO_LARGE);
    expect(outcomeOf(`password="${urls.slice(0, 1_000)}"`)).toBeLessThan(100);
  }, 60_000);

  it('GR-001: keeps every line of a long private key', () => {
    const [begin = ''] = fakeSecrets.privateKeyLines();

    const lines = redact(begin + '\nabcd'.repeat(1_000_000)).text.split('\n');

    expect(lines).toHaveLength(1_000_001);
    expect([...new Set(lines)]).toEqual([marker('private-key')]);
  }, 60_000);
});
