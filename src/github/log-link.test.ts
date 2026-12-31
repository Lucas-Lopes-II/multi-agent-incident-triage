import { describe, expect, it } from 'vitest';

import { usableLogLink } from './log-link.ts';

describe('the link to a log', () => {
  it('accepts an absolute HTTPS link and keeps its meaning', () => {
    const link = 'https://storage.example.test/logs/42?sig=abc%20def&x=1#top';

    expect(usableLogLink(link)).toBe(link);
  });

  it('returns a realistic signed link unchanged', () => {
    const link =
      'https://storage.example.test/pipelines/job-42/logs/part-1.txt' +
      '?sv=2026-01-01&se=2026-12-19T12%3A00%3A00Z&sp=r&spr=https' +
      '&sig=fake%2Bsignature%2FValue%3D%3D&rscd=attachment%3B%20filename%3Dlog.txt' +
      '&x-id=0123456789abcdef0123456789abcdef';

    expect(usableLogLink(link)).toBe(link);
  });

  it('returns the address as the URL parser reads it', () => {
    expect(usableLogLink('HTTPS://Storage.Example.test')).toBe(
      'https://storage.example.test/',
    );
  });

  it.each([
    ['a missing link', null],
    ['an empty link', ''],
    ['a plain http link', 'http://storage.example.test/log'],
    ['another scheme', 'ftp://storage.example.test/log'],
    ['a data link', 'data:text/plain,abc'],
    ['a relative link', '/logs/42?sig=abc'],
    ['a link with no scheme', 'storage.example.test/logs/42'],
    ['a protocol-relative link', '//storage.example.test/logs/42'],
    ['a link with a user name', 'https://user@storage.example.test/log'],
    ['a link with a password', 'https://:pass@storage.example.test/log'],
    ['a link with both', 'https://user:pass@storage.example.test/log'],
    ['a link with an empty user name', 'https://@storage.example.test/log'],
    ['a link with only a colon', 'https://:@storage.example.test/log'],
    [
      'a link with a backslash after the host',
      'https://storage.example.test\\log',
    ],
    [
      'a link with a backslash in the path',
      'https://storage.example.test/a\\b',
    ],
    ['a link with a backslash first', 'https://\\storage.example.test/log'],
    [
      'a link with a port that is too big',
      'https://storage.example.test:99999/log',
    ],
    ['a link with no host', 'https:///log'],
    ['a link with backslashes', 'https:\\\\storage.example.test\\log'],
    ['a link with a space', 'https://storage.example.test/a b'],
    ['a link with a leading space', ' https://storage.example.test/log'],
    ['a link with a line break', 'https://storage.example.test/a\nb'],
    ['a link with a tab', 'https://storage.example.test/a\tb'],
    ['a link with a control character', 'https://storage.example.test/a\x00b'],
    ['a link with a character outside ASCII', 'https://storage.example.test/á'],
    ['a look-alike host', 'https://stоrage.example.test/log'],
  ])('refuses %s', (_name, value) => {
    expect(usableLogLink(value)).toBeUndefined();
  });
});
