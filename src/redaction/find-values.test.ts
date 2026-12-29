import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '../../tests/support/fake-secrets.ts';
import { seededRandom } from '../../tests/support/generated-runs.ts';
import { countTo, findValues, type Place } from './find-values.ts';

/** Every place where a value starts, found in the simplest way, joined when they overlap. */
function findSlowly(text: string, values: readonly Place[]): Place[] {
  // From the last to the first, so that the first place of a value decides its kind.
  const kinds = new Map(
    values
      .toSorted((a, b) => a.start - b.start)
      .reverse()
      .map(({ start, end, kind }) => [text.slice(start, end), kind]),
  );
  const byLength = [...kinds].sort(([a], [b]) => b.length - a.length);
  const found: Place[] = [];
  for (let start = 0; start < text.length; start++) {
    const value = byLength.find(([value]) => text.startsWith(value, start));
    if (value === undefined) continue;
    const end = start + value[0].length;
    const last = found.at(-1);
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else found.push({ start, end, kind: value[1] });
  }
  return found;
}

describe('findValues', () => {
  it('GR-001: finds a value everywhere, also in a longer word, with the kind of its first place', () => {
    const secret = fakeSecrets.password().slice(0, 8);
    const text = `-p${secret}x\nPWD=${secret}\n::add-mask::${secret}`;
    const [flag, variable, mask] = [2, text.indexOf('=') + 1, -secret.length];
    const at = (from: number, kind: Place['kind']) => {
      const start = from < 0 ? text.length + from : from;
      return { start, end: start + secret.length, kind };
    };
    const values = [at(mask, 'masked-value'), at(variable, 'secret-variable')];

    expect(findValues(text, values)).toEqual(
      [flag, variable, mask].map((start) => at(start, 'secret-variable')),
    );
    expect(findValues(text, [])).toEqual([]);
  });

  // Few letters, so that the values overlap, hold each other and share their start.
  it('GR-001: covers the same characters as a simple search, over generated texts', () => {
    const random = seededRandom(25);
    const kinds: Place['kind'][] = ['jwt', 'email', 'url-password'];
    for (let n = 0; n < 2_000; n++) {
      const letters = ['ab', 'aaab', 'a\u{1F600}é'][random(3)] ?? '';
      const length = 10 + random(100);
      const text = Array.from(
        { length },
        () => letters[random(letters.length)],
      ).join('');
      const values = Array.from({ length: random(30) }, () => {
        const start = random(length - 8);
        const end = Math.min(length, start + 8 + random(24));
        return { start, end, kind: kinds[random(3)] ?? 'jwt' };
      });

      expect(findValues(text, values)).toEqual(findSlowly(text, values));
    }
  });

  it('never takes another text for a value, also one written to have the same hash', () => {
    let [value, opposite] = ['a', 'b'];
    for (let n = 0; n < 11; n++) {
      [value, opposite] = [value + opposite, opposite + value];
    }
    const start = 'x'.repeat(512);
    const text = `${start}${value} ${start}${opposite}`;
    const place = { start: 0, end: 512 + value.length, kind: 'jwt' } as const;

    expect(findValues(text, [place])).toEqual([place]);
    const escape = { start: 0, end: 8, kind: 'jwt' } as const;
    expect(findValues('ubee1000 \\u0017000', [escape])).toEqual([escape]);
  });

  const at = (start: number, end: number) =>
    ({ start, end, kind: 'jwt' }) as const;

  it('GR-001: a written line break in a value is not a real one', () => {
    const text = String.raw`abcd\u000aefgh abcd\\u000Defgh` + ' abcd\nefgh';
    expect(findValues(text, [at(0, 14)])).toEqual([at(0, 14), at(15, 30)]);
  });

  it('GR-001: finds a value whose place ends inside an escape', () => {
    const text = String.raw`abcdefgh\\u0022 abcdefgh`;
    expect(findValues(text, [at(0, 9)])).toEqual([at(0, 9), at(16, 24)]);
  });

  it('GR-001: finds a copy that starts in an escape among many values', () => {
    const numbers = Array.from({ length: 200 }, (_, n) => String(1_000 + n));
    const listed = numbers.map((n) => `ubee${n} zbee${n} `).join('');
    const text = listed + numbers.map((n) => `\\ubee${n} `).join('');
    const values = numbers.flatMap((_, n) => [
      at(18 * n, 18 * n + 8),
      at(18 * n + 9, 18 * n + 17),
    ]);

    expect(findValues(text, values)).toHaveLength(600);
  });

  it('is not slow for many values with the same start, as the JWTs of one server', () => {
    const jwts = Array.from(
      { length: 20_000 },
      () => `eyJhbGciOiJIUzI1NiJ9.${fakeSecrets.password().repeat(20)}`,
    );
    const values = jwts.map((jwt, n) => {
      const start = n * (jwt.length + 1);
      return { start, end: start + jwt.length, kind: 'jwt' as const };
    });

    const found = findValues([...jwts, ...jwts].join('\n'), values);
    expect(found).toHaveLength(2 * jwts.length);
  }, 30_000);

  it('is not slow for a value with a long run of one letter', () => {
    const end = 200_000;
    const text = `${'a'.repeat(end - 1)}b\n${'a'.repeat(end)}`;
    const place = { start: 0, end, kind: 'jwt' } as const;

    expect(findValues(text, [place])).toEqual([place]);
  }, 30_000);

  // Without the steps that its name says, each search ends below its limit.
  const nested = `abcdefgh${'a'.repeat(999)}${'abcdefghaaaaaaaab'.repeat(200)}`;
  const ends = Array.from({ length: 100 }, (_, n) => 8 + n);
  const inEscapes = `u0061bcd${'a'.repeat(100)}${'\\u0061bcdaaaaaaaaab'.repeat(100)}`;
  const unfinished = `${'abcdefgh\\u'.repeat(20)}${' '.repeat(1_000)}`;
  const unfinishedEnds = Array.from({ length: 20 }, (_, n) => 10 * (n + 1));
  const nestedEnds = Array.from({ length: 1_000 }, (_, n) => 8 + n);
  it.each([
    ['comparisons', 'abcdefgh '.repeat(100), [8], 1_250],
    ['values', 'abcdefgh', Array<number>(100).fill(8), 2_500],
    ['sorted values', `abcdefg${'a'.repeat(100)}`, ends, 3_500],
    ['values to read', `abcdefg\\${'a'.repeat(99)}`, ends, 4_700],
    ['escapes', '\\u0061'.repeat(1_000), [6_000], 42_000],
    ['second search', `\\bcdefg${'a'.repeat(3_000)}`, ends, 10_500],
    ['search for unfinished escapes', unfinished, unfinishedEnds, 17_600],
    ['values that start in an escape', inEscapes, ends, 10_000],
    ['shorter values inside a longer one', nested, nestedEnds, 100_000],
  ])('GR-003: its limit of work counts the %s', (_, text, ends, maxSteps) => {
    const values = ends.map((end) => ({ start: 0, end, kind: 'jwt' as const }));
    expect(() => findValues(text, values, countTo(maxSteps))).toThrow(/limit/);
  });

  it.each([
    ['at its limit of work', 60_000],
    ['for a value that is too short', 7],
  ])(
    'GR-003: throws %s, with nothing of the text in the error',
    (_, end) => {
      const text = 'Q'.repeat(2 * end);
      const at = { start: 0, end: 8, kind: 'jwt' } as const;
      const search = () => findValues(text, [at, { ...at, end }]);
      expect(search).toThrow(/^[^Q]*(limit|too short)[^Q]*$/);
    },
    30_000,
  );
});
