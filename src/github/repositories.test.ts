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

  it('GR-002: accepts an owner with an underscore, as managed users have', () => {
    expect(parseRepositories('mona_acme/web')).toEqual(['mona_acme/web']);
    expect(findAllowedRepository(['mona_acme/web'], 'MONA_ACME/web')).toBe(
      'mona_acme/web',
    );
  });

  it('GR-002: accepts the longest owner and repository name, and no longer ones', () => {
    const owner = 'o'.repeat(39);
    const name = 'r'.repeat(100);
    const list = parseRepositories(`${owner}/${name}`);
    expect(findAllowedRepository(list, `${owner.toUpperCase()}/${name}`)).toBe(
      `${owner}/${name}`,
    );
    expect(findAllowedRepository(list, `${owner}x/${name}`)).toBeUndefined();
    expect(findAllowedRepository(list, `${owner}/${name}r`)).toBeUndefined();
  });

  it('GR-002: says what is refused, so ".git" or a dotted owner can be fixed', () => {
    for (const text of ['acme/web.git', 'my.org/web']) {
      expect(() => parseRepositories(text)).toThrow(/\.git/);
      expect(() => parseRepositories(text)).toThrow(/owner/);
    }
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

  it('GR-002: finds nothing for a Kelvin sign, which lowercases to k', () => {
    const list = parseRepositories('acme/work');
    expect(findAllowedRepository(list, 'acme/work')).toBe('acme/work');
    expect(findAllowedRepository(list, 'acme/wor\u212A')).toBeUndefined();
  });

  it('GR-002: finds nothing for a dotless i, which uppercases to I', () => {
    const list = parseRepositories('acme/api.v2,acme/API.V3');
    expect(findAllowedRepository(list, 'acme/ap\u0131.v2')).toBeUndefined();
    expect(findAllowedRepository(list, 'acme/AP\u0131.V3')).toBeUndefined();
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
