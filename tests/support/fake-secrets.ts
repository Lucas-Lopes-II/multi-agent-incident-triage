import { randomInt } from 'node:crypto';

// Fake secrets are built when the tests run and never stored in the repository: a public
// repository full of secret-looking strings would trip secret scanners and worry readers.

const UPPER_AND_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const ALPHANUMERIC = `${UPPER_AND_DIGITS}abcdefghijklmnopqrstuvwxyz`;
const BASE64 = `${ALPHANUMERIC}+/`;
const BASE64URL = `${ALPHANUMERIC}-_`;

function randomString(alphabet: string, length: number): string {
  return Array.from(
    { length },
    () => alphabet[randomInt(alphabet.length)],
  ).join('');
}

function base64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}

// Split so that this file never contains a full PEM header.
const PEM_DASHES = '-'.repeat(5);
const pemLine = (word: string) =>
  `${PEM_DASHES}${word} PRIVATE KEY${PEM_DASHES}`;

export const fakeSecrets = {
  /** A classic token. `ghs` makes the old form of an installation token. */
  githubToken: (prefix: 'ghp' | 'ghs' = 'ghp') =>
    `${prefix}_${randomString(ALPHANUMERIC, 36)}`,
  /**
   * GitHub's current installation token, also the `GITHUB_TOKEN` of Actions: `ghs_`, the app id and
   * a JWT, about 520 characters with dots, dashes and underscores.
   */
  githubInstallationToken: (signatureLength = 342) =>
    `ghs_15368_${[
      base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
      base64url(
        JSON.stringify({
          iss: 'github',
          installation_id: randomInt(1_000_000, 99_999_999),
          exp: 1798000000,
        }),
      ),
      randomString(BASE64URL, signatureLength),
    ].join('.')}`,
  githubFineGrainedToken: () =>
    `github_pat_${randomString(ALPHANUMERIC, 22)}_${randomString(ALPHANUMERIC, 59)}`,
  awsAccessKey: () => `AKIA${randomString(UPPER_AND_DIGITS, 16)}`,
  googleApiKey: () => `AIza${randomString(BASE64URL, 35)}`,
  jwt: () =>
    [
      base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
      base64url(
        JSON.stringify({
          sub: randomString(ALPHANUMERIC, 12),
          iat: 1764316800,
        }),
      ),
      randomString(BASE64URL, 43),
    ].join('.'),
  password: () => randomString(ALPHANUMERIC, 20),
  awsSecretKey: () => randomString(BASE64, 40),
  email: () => `${randomString(ALPHANUMERIC, 8).toLowerCase()}@example.com`,
  /** The lines of a PEM private key, without line breaks. */
  privateKeyLines: (bodyLines = 4) => [
    pemLine('BEGIN'),
    ...Array.from({ length: bodyLines }, () => randomString(BASE64, 64)),
    pemLine('END'),
  ],
};
