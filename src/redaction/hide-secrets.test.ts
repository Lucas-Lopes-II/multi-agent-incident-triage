import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { SECRET_PATTERNS } from './patterns.ts';
import { hideSecrets, redactLog, removeHiddenCharacters } from './redact.ts';

describe('hideSecrets', () => {
  const token = fakeSecrets.githubToken();
  const [key, email] = [fakeSecrets.awsAccessKey(), fakeSecrets.email()];
  const [first, second] = [fakeSecrets.password(), fakeSecrets.password()];
  const privateKey = fakeSecrets.privateKeyLines().join('\n');
  const phrase = `my ${key} and ${token}!`;
  // Markers before, inside and after other secrets. The first header takes a part of the private
  // key's marker, and the second one starts after the "[" of the token's.
  const log = [
    `\x1b[31m${key}\x1b[0m password=${first}, ${token}`,
    `Authorization: ${first} ${privateKey}`,
    `{"password": "${phrase}", "pass": "${second}"${key}${email}`,
    `Authorization: ${token}`,
    `end of the log, pass=${second}`,
  ].join('\n');
  const text = removeHiddenCharacters(log);
  const result = hideSecrets(text);

  it('GR-001: keeps the place of every secret in the text without its color codes', () => {
    const found = result.places.map(({ start, end, kind }) => [
      kind,
      text.slice(start, end),
    ]);

    expect(found).toEqual([
      ['private-key', privateKey],
      ...Array<unknown>(3).fill(['github-token', token]),
      ...Array<unknown>(3).fill(['aws-access-key', key]),
      ['authorization-header', `${first} ${privateKey}`],
      ['authorization-header', token],
      ['secret-variable', `${first},`],
      ['secret-variable', `"${phrase}"`],
      ['secret-variable', `"${second}"`],
      ['secret-variable', second],
      ['email', email],
    ]);
  });

  it('GR-001: gives the shown text when each replacement is written into the original', () => {
    let shown = '';
    let copied = 0;
    for (const replacement of result.replacements) {
      shown += text.slice(copied, replacement.start) + replacement.shown;
      copied = replacement.end;
    }

    expect(shown + text.slice(copied)).toBe(result.text);
    expect(result.text.split('\n')).toHaveLength(text.split('\n').length);
  });

  it('GR-001: one marker can hide several secrets, and each one keeps its place', () => {
    const line = `${token} API_KEY="${first}:" X_TOKEN="#${token}${second}:" PASS="#${key}" x`;
    const { text: shown, places } = hideSecrets(line);

    expect(shown).toBe(
      '[REDACTED:github-token] API_KEY=[REDACTED:secret-variable] x',
    );
    const found = places.filter(({ kind }) => kind === 'secret-variable');
    expect(found.map(({ start, end }) => line.slice(start, end))).toEqual([
      `"${first}:" X_TOKEN="`,
      `"#${token}${second}:" PASS="`,
      `"#${key}"`,
    ]);
    // The last one can end inside the marker of a key.
    const cut = `pass="${first}:" pwd="# `;
    const last = hideSecrets(cut + privateKey).places.at(-1);
    expect(last).toMatchObject({ start: cut.length - 3, end: cut.length });
    // A name inside the value is a part of it, so the hidden text ends where it did.
    const json = `{"pass":"a pwd='${first}:","n":"b"}`;
    expect(hideSecrets(`${json} 'x'`).text).toMatch(/^[^x]*\]\} 'x'$/);
  });

  it('GR-001: neither the places nor their values leave redaction', () => {
    const redacted = redactLog(log);

    expect(Object.keys(redacted).sort()).toEqual(['counts', 'lines', 'text']);
    for (const secret of [token, key, first, second]) {
      expect(JSON.stringify(redacted)).not.toContain(secret);
    }
  });

  it('every pattern has the flag g, without which its search would never end', () => {
    expect(SECRET_PATTERNS.filter(({ regex }) => !regex.global)).toEqual([]);
  });

  it('GR-001: searches from the start, also after a search that failed in the middle', () => {
    for (const { regex } of SECRET_PATTERNS) regex.lastIndex = text.length;
    expect(hideSecrets(text)).toEqual(result);
  });
});
