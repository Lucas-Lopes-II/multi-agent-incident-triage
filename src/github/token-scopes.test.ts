import { describe, expect, it } from 'vitest';

import { READ_ONLY_SCOPES, scopesAreReadOnly } from './token-scopes.ts';

describe('the scopes of a token', () => {
  it.each([
    ['no header', null],
    ['an empty header', ''],
    ['a header of spaces', '   '],
    ['one read-only scope', 'read:org'],
    ['several, as GitHub writes them', 'read:org, read:user, user:email'],
    ['extra spaces', '  read:org ,   read:project  '],
    ['no spaces', 'read:org,read:user'],
  ])('accepts %s', (_name, header) => {
    expect(scopesAreReadOnly(header)).toBe(true);
  });

  it.each([
    ['a scope that can write', 'repo'],
    ['a scope that GitHub may add tomorrow', 'read:future_thing'],
    ['a harmless-sounding scope that can write', 'repo:status'],
    ['another one', 'security_events'],
    ['another one', 'public_repo'],
    ['another one', 'gist'],
    ['one that marks threads and watches', 'notifications'],
    ['a write scope after a read-only one', 'read:org, read:user, repo'],
    ['a write scope before a read-only one', 'repo, read:org'],
    ['a write scope in the middle', 'read:org, workflow, read:user'],
    ['capital letters', 'READ:ORG'],
    ['a tab around a scope', 'read:org,\tread:user'],
    ['a line break', 'read:org\nrepo'],
    ['an empty item', 'read:org,,read:user'],
    ['a final comma', 'read:org,'],
    ['a first comma', ',read:org'],
    ['a repeated scope', 'read:org, read:org'],
    ['a space inside a scope', 'read: org'],
    ['a semicolon list', 'read:org; read:user'],
    ['a look-alike letter', 'rеad:org'],
    ['only a tab', '\t'],
    ['only a line break', '\n'],
    ['only a no-break space', '\u00a0'],
    ['only a byte order mark', '\ufeff'],
    ['a null character', 'read:org\0'],
    ['text that is not a list', 'all of them'],
    ['a very long header', `read:org${' '.repeat(600)}`],
  ])('refuses %s', (_name, header) => {
    expect(scopesAreReadOnly(header)).toBe(false);
  });

  it('allows only scopes that GitHub describes as read-only', () => {
    expect([...READ_ONLY_SCOPES].sort()).toEqual([
      'read:org',
      'read:project',
      'read:user',
      'user:email',
    ]);
  });
});
