import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { marker, redact } from './redact.ts';

const TIMESTAMP = '2026-11-28T10:15:42.1234567Z';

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

  it('GR-001: keeps the more specific kind and counts each secret once', () => {
    const result = redact(
      [
        `GITHUB_TOKEN=${fakeSecrets.githubToken()}`,
        `Authorization: Bearer ${fakeSecrets.jwt()}`,
        `https://x-access-token:${fakeSecrets.githubToken()}@github.com/org/repo`,
      ].join('\n'),
    );

    expect(result.text).toBe(
      [
        'GITHUB_TOKEN=[REDACTED:github-token]',
        'Authorization: Bearer [REDACTED:jwt]',
        'https://x-access-token:[REDACTED:github-token]@github.com/org/repo',
      ].join('\n'),
    );
    expect(result.counts).toEqual({ 'github-token': 2, jwt: 1 });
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
  ])('GR-001: leaves %s alone', (_name, line) => {
    expect(redact(line)).toEqual({ text: line, counts: {} });
  });
});

describe('redact', () => {
  it.each([
    ['github-token', fakeSecrets.githubToken],
    ['github-token', fakeSecrets.githubFineGrainedToken],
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

  // V8 runs out of backtracking stack when a repeat like {36,} runs over a few megabytes. So
  // these words, well under the 50 MB limit, once made redaction fail, and the log was refused.
  it.each([
    ['ghp_', 'github-token'],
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
});
