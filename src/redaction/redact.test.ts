import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { redact } from './redact.ts';

const TIMESTAMP = '2026-11-28T10:15:42.1234567Z';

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
