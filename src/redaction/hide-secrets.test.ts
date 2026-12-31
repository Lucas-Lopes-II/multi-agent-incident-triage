import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { countTo } from './find-values.ts';
import { valuesOf } from './hidden-values.ts';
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
    const line = `API_KEY="${first}:" X_TOKEN="#${token}${second}:" PASS="#${key}" x`;
    const { places } = hideSecrets(line);

    expect(redactLog(line).text).toBe('API_KEY=[REDACTED:secret-variable] x');
    const found = places.filter(({ kind }) => kind === 'secret-variable');
    expect(found.map(({ start, end }) => line.slice(start, end))).toEqual([
      `"${first}:" X_TOKEN="`,
      `"#${key}"`,
      `"#${token}${second}:" PASS="`,
    ]);
  });

  it.each([
    [
      String.raw`[["TOKEN", "?token=①:b"], ["PWD", "a token=\"②"], ["SECRET", "③\" ④"]]`,
      5,
    ],
    [
      String.raw`["PASS=a token=\"①:b", "SECRET=Password=②\"&③\"", "API_KEY=--password ④"]`,
      3,
    ],
    // The second value has a setting that ends before it does.
    [`["PASS=①:", 'SECRET=x?token=②" ③', 'n']`, 2],
    // No marker covers the second name.
    [String.raw`["--api-key","①\" ②","--password","?token=③\"④:b","end"]`, 3],
    // Values that are too short to look for on the other lines.
    ['["--password", "a", "--token", ":", "--api-key", "④"]', 3],
  ])('GR-001: each secret of a line counts once: %s', (line, count) => {
    const secrets = ['Kq7Zp2XwV9mT', 'Yt5Rb8NcQ3vW', 'Gm3Hd6Fs9BnK', 'z'];
    const own = line.replace(
      /[①-④]/g,
      (one) => secrets['①②③④'.indexOf(one)] ?? '',
    );
    const { text: shown, counts } = redactLog(own);
    expect(secrets.filter((one) => shown.includes(one))).toEqual([]);
    expect(counts).toEqual({ 'secret-variable': count });
  });

  const searches = 'pass=":" ;\n'.repeat(100);

  it.each([
    ['searches', searches, 10_000],
    ['characters', `pass=":"${' x'.repeat(70)}\n`.repeat(100), 50_000],
    ['read again', `pass="a:" ${'pwd=x,'.repeat(200)}" x\n`, 100_000],
    ['of a long secret', `pass=":" pass="#${'x'.repeat(5_000)}" y`, 20_000],
  ])('GR-003: the limit counts the search in a marker: %s', (_, one, steps) => {
    expect(() => hideSecrets(one, countTo(steps))).toThrow(/limit/);
  });

  it('GR-003: one limit counts all the work on a log', () => {
    // The search in the markers needs 20% of the limit, and the rest of the work 90%.
    const one = `pass="a:" ${'pwd=x,'.repeat(200)}" x\n`;
    expect(() => redactLog(one.repeat(335))).toThrow(/Redaction failed/);
  }, 30_000);

  it.each([
    ['many lines', searches, 30_000],
    ['a long line', `pass="a:" ${'x '.repeat(50_000)}" y`, 50_000],
    ['open quotes', `pass=":" pass='a"; `.repeat(500), 2_700_000],
    [
      'a short secret',
      `${`pass=":" pass='a"; `.repeat(20)}\n`.repeat(5),
      500_000,
    ],
    [
      'a long secret',
      `pass="a:" pwd='#${'x '.repeat(600)}${'"--token","a:",'.repeat(500)}'`,
      1_000_000,
    ],
  ])('GR-003: a search in the markers of %s stays short', (_, one, steps) => {
    const count = countTo(steps);
    const { places } = hideSecrets(one, count);
    // A long secret that goes on over many others is not searched for each of them.
    const covered = places.filter(({ isCovered }) => isCovered);
    expect(() => valuesOf(one, covered, count)).not.toThrow();
  });

  it('GR-001: a secret that a pattern found too counts once', () => {
    const line = `[["X_TOKEN","${first}:"],["Authorization","${second}"]]`;
    expect(redactLog(line).counts).toEqual({
      'secret-variable': 1,
      'authorization-header': 1,
    });
  });

  it('GR-003: a marker that grows over many secrets is made once', () => {
    const { text: shown } = redactLog('pass=":" pass="#'.repeat(50_000));
    expect(shown).toBe('pass=[REDACTED:secret-variable]');
  }, 8_000);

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
