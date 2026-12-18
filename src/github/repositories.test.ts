import { describe, expect, it } from 'vitest';
import {
  RepositoryListError,
  findAllowedRepository,
  parseRepositories,
} from './repositories.ts';

const allowed = parseRepositories('Acme/Web-App, acme/api.v2');

describe('parseRepositories', () => {
  it('GR-002: reads a comma-separated list and trims each name', () => {
    expect(parseRepositories(' Acme/Web-App ,acme/api.v2 ')).toEqual([
      'Acme/Web-App',
      'acme/api.v2',
    ]);
  });

  it.each([
    ['an empty text', ''],
    ['only blanks and commas', ' , ,'],
    ['an empty entry', 'acme/web,,acme/api'],
    ['a name with no owner', 'web'],
    ['extra path parts', 'acme/web/extra'],
    ['a full URL', 'https://github.com/acme/web'],
    ['a dot name', 'acme/.'],
    ['a double-dot name', 'acme/..'],
    ['a letter from another alphabet', 'acme/wеb'],
    ['a name that GitHub would read as the same repository', 'acme/web.git'],
    ['an overlong repository', `acme/${'a'.repeat(101)}`],
    ['an overlong owner', `${'a'.repeat(40)}/web`],
    ['the same repository twice', 'acme/web,Acme/WEB'],
  ])('GR-002: refuses %s, naming the setting', (_label, text) => {
    expect(() => parseRepositories(text)).toThrow(RepositoryListError);
    expect(() => parseRepositories(text)).toThrow(/TRIAGE_REPOSITORIES/);
  });

  it('GR-002: does not echo the refused entry in the message', () => {
    expect(() => parseRepositories('acme/web?token=abc123')).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining('abc123') as unknown,
      }) as Error,
    );
  });
});

describe('findAllowedRepository', () => {
  it('GR-002: finds a name without letter case, spelled as in the settings', () => {
    expect(findAllowedRepository(allowed, 'ACME/web-app')).toBe('Acme/Web-App');
    expect(findAllowedRepository(allowed, 'acme/API.V2')).toBe('acme/api.v2');
  });

  it('GR-002: finds the exact spelling too', () => {
    expect(findAllowedRepository(allowed, 'Acme/Web-App')).toBe('Acme/Web-App');
  });

  it.each([
    ['another repository', 'acme/other'],
    ['another owner', 'evil/web-app'],
    ['extra path parts', 'acme/web-app/../api.v2'],
    ['a trailing path part', 'acme/web-app/'],
    ['a full URL', 'https://github.com/acme/web-app'],
    ['a URL with no scheme', 'github.com/acme/web-app'],
    ['a Cyrillic look-alike letter', 'acme/web-аpp'],
    ['a Kelvin sign that lowercases to k', 'ac\u212Ae/web-app'],
    ['a dotless i that uppercases to I', 'acme/web-app\u0131'],
    ['a dot name', '.'],
    ['a double-dot name', '..'],
    ['a name with a dot as its repository', 'acme/..'],
    ['surrounding spaces', ' acme/web-app'],
    ['a trailing newline', 'acme/web-app\n'],
    ['a query string', 'acme/web-app?x=1'],
    ['a percent-encoded slash', 'acme%2Fweb-app'],
    ['an empty name', ''],
    ['an overlong name', `acme/${'a'.repeat(5000)}`],
  ])('GR-002: finds nothing for %s', (_label, name) => {
    expect(findAllowedRepository(allowed, name)).toBeUndefined();
  });

  it('GR-002: finds nothing when the list is empty', () => {
    expect(findAllowedRepository([], 'acme/web-app')).toBeUndefined();
  });

  it('GR-002: finds nothing for a value that is not a string', () => {
    expect(
      findAllowedRepository(allowed, 42 as unknown as string),
    ).toBeUndefined();
  });
});
