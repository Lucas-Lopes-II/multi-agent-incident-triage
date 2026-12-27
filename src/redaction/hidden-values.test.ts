import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { countTo } from './find-values.ts';
import { valuesOf } from './hidden-values.ts';
import { RedactionError, hideSecrets, redact } from './redact.ts';

const TIME = '2026-11-29T10:15:42.1234567Z ';
const [first, second] = [fakeSecrets.password(), fakeSecrets.password()];

/**
 * In an example, `①` and `②` are passwords. The first line shows them in a form that the patterns
 * know. On the other lines, what is between « and » must be hidden and the rest must stay, both
 * before that first line and after it.
 */
function expectOtherLines(example: string): void {
  const [line = '', ...others] = example
    .replaceAll('①', first)
    .replaceAll('②', second)
    .split(' | ');
  const written = others.map((other) => other.replace(/[«»]/g, ''));
  const hidden = others.map((other) => other.replace(/«[^»]*»/g, '¤'));
  const anyKind = (text: string) => text.replace(/\[REDACTED:[a-z-]+\]/g, '¤');
  const shown = (lines: string[]) =>
    anyKind(redact(lines.map((text) => TIME + text).join('\n')).text).split(
      '\n',
    );
  const expected = hidden.map((text) => TIME + anyKind(text));

  expect(shown([line, ...written]).slice(1)).toEqual(expected);
  expect(shown([...written, line]).slice(0, -1)).toEqual(expected);
}

describe('redact: a value hidden once is hidden on every line', () => {
  it.each([
    // The value, also inside a longer word, without its quotes and without the scheme before it.
    '+ export API_PASSWORD=① | curl -u deploy:«①» https://r | mysql -p«①»x',
    'DB_PASSWORD="①" | say "«①»"',
    'token: "Bearer ①" | -p «①» | -p «Bearer ①»',
    'token: Bearer "①" | -p «①»',
    'token: Bearer ① | -p «①»',
    'password="Bearer abc12))" | -p «Bearer abc12))» x | -p «Bearer abc12» x',
    'https://deploy:①@example.com | -p «①»',
    'echo "::add-mask::①" && npm test | -p «①» | npm test',
    // The long and the short form, because a password can end in ")".
    'password=①, user=x | -p «①»',
    '(password=①)) | -p «①))» x | -p «①») x | -p «①» x',
    '(password=abcdef!)) | -p «abcdef!))» x | -p «abcdef!)» x | -p abcdef! x',
    '{"cmd":"x --password=①"} | -p «①»',
    String.raw`{"cmd":"x --password=\u0022①)\u0022"} | -p «①)» | -p «①»`,
    // At least 8 characters, without the quotes. An emoji is one.
    'password: abc1234 | abc1234',
    'password: "abc1234" | "abc1234"',
    '--password=abc1234"} | abc1234"}',
    'password: 🔑🔑🔑🔑🔑🔑🔑 | 🔑🔑🔑🔑🔑🔑🔑',
    'password: 🔑🔑🔑🔑🔑🔑🔑🔑 | «🔑🔑🔑🔑🔑🔑🔑🔑»',
  ])('GR-001: %s', expectOtherLines);

  it.each([
    // A phrase, whose first word ends in ":" or that stands in brackets, and a name before a value.
    'refresh token: ConnectionError: refused by 10.0.0.5 | ConnectionError: refused by 10.0.0.5',
    'Authorization: Error: connect-timeout to 10.0.0.5 | Error: connect-timeout to 10.0.0.5',
    '::add-mask::Error: my ① | «Error: my ①»',
    '+ master_password = (generated-later by apply) | id = (generated-later by apply)',
    'credentials: private_api_key = ① | private_api_key is wrong',
    // A word for "no value", the name of a secret and a reference to a variable.
    'password: "********", | ********',
    'API_TOKEN="Bearer undefined" | undefined is not a function',
    '--token NPM_TOKEN | NPM_TOKEN is not set',
    '::add-mask::NPM_TOKEN | NPM_TOKEN is not set',
    'password="$NPM_TOKEN" | -p $NPM_TOKEN',
    'password=$DB2_PASSWORD, | -p $DB2_PASSWORD',
    'token: ${NPM_TOKEN}, | -p ${NPM_TOKEN}',
    'password=$env:NPM_TOKEN | -p $env:NPM_TOKEN',
    'password=%NPM_TOKEN% | -p %NPM_TOKEN%',
    '::add-mask::${{ secrets.NPM_TOKEN }} | with ${{ secrets.NPM_TOKEN }}',
    'password=$X7K2M9QW | -p «$X7K2M9QW»',
    'password=$MYPASS2, | -p «$MYPASS2»',
    // A plain word, but not after ::add-mask::. Text after it makes it another value.
    'DB_PASSWORD: postgres, | role "postgres" does not exist',
    'DB_PASSWORD: (unauthorized) | (unauthorized)',
    'Failed to get token: ECONNREFUSED | connect ECONNREFUSED',
    'password: postgresdatabase | «postgresdatabase»',
    'password: postGres | «postGres»',
    '::add-mask::postgres | role "«postgres»" does not exist',
    'password: ........ | ........',
    // The time at the start of a line, and a marker that the log already had.
    'password: 2026-11-29 | on «2026-11-29»',
    'password: secret-variable | [REDACTED:secret-variable] «secret-variable»',
    "'pwd=[REDACTED:jwt]①' | [REDACTED:jwt] | x [REDACTED:jwt]«①»",
  ])('GR-001: what is not a secret stays: %s', expectOtherLines);

  it('GR-001: a copy keeps its own kind or gets the one of its first line, and counts', () => {
    const log = [
      `curl -u x:${first}`,
      `::add-mask::${first}`,
      `password=${first}`,
      `"password": "Sup3r ${second}"`,
      `::add-mask::x password: Sup3r ${second}!`,
    ];

    expect(redact(log.join('\n'))).toEqual({
      text: [
        'curl -u x:[REDACTED:masked-value]',
        '::add-mask::[REDACTED:masked-value]',
        'password=[REDACTED:secret-variable]',
        '"password": [REDACTED:secret-variable]',
        '::add-mask::[REDACTED:masked-value]',
      ].join('\n'),
      counts: { 'masked-value': 3, 'secret-variable': 3 },
    });
  });

  it('GR-001: a copy that a pattern hides in part gets one marker, counted once', () => {
    const [value, other] = [`Sup3r ${first}`, `ab${second} -----`];
    const log = [
      `::add-mask::${value}`,
      `'API_TOKEN=${other}'`,
      `password: ${value}, ${other}`,
      `got ${value}`,
      `${other}BEGIN PRIVATE KEY-----`,
      '-----END PRIVATE KEY-----',
      'password=short',
    ];

    expect(redact(log.join('\n'))).toEqual({
      text: [
        '::add-mask::[REDACTED:masked-value]',
        "'API_TOKEN=[REDACTED:secret-variable]'",
        'password: [REDACTED:secret-variable], [REDACTED:secret-variable]',
        'got [REDACTED:masked-value]',
        '[REDACTED:private-key]',
        '[REDACTED:private-key]',
        'password=[REDACTED:secret-variable]',
      ].join('\n'),
      counts: { 'private-key': 1, 'masked-value': 2, 'secret-variable': 4 },
    });
  });

  const formsOf = (log: string, maxSteps?: number) =>
    valuesOf(log, hideSecrets(log).places, countTo(maxSteps));
  const manyForms = `password="Bearer ${first}${')'.repeat(1_000)}"\n`;

  it('GR-003: a value has few forms, and the limit of work counts them', () => {
    expect(formsOf(manyForms)).toHaveLength(4);
    expect(() => formsOf(manyForms.repeat(10), 2_500)).toThrow(/limit/);
    const simple = `password=${first},\n`.repeat(10);
    expect(() => formsOf(simple, 1_500)).toThrow(/limit/);
  });

  it('GR-003: a very long value gets an answer', () => {
    for (const part of ['Bearer ', 'a1']) {
      const { counts } = redact(`password="${part.repeat(5_000_000)}"`);
      expect(counts).toEqual({ 'secret-variable': 1 });
    }
  }, 30_000);

  it('GR-003: fails at the limit of the search, and never shows the log', () => {
    const long = 'Q'.repeat(60_000);
    const log = `password=QQQQQQQQ\npassword=${long}\n${long}${long}`;

    expect(() => redact(log)).toThrow(RedactionError);
  }, 30_000);
});
