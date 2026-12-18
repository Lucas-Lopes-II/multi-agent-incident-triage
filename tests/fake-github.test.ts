import { expect, it } from 'vitest';

import { createFakeGithub } from './support/fake-github.ts';

it('a body that breaks halfway delivers its first half, then fails', async () => {
  const github = createFakeGithub({
    answer: () => ({ body: 'abcdefgh', stopHalfway: 'error' }),
  });
  const response = await github.fetch(
    'https://api.github.com/repos/acme/widgets',
  );
  const reader = response.body?.getReader();

  const first = await reader?.read();

  expect(new TextDecoder().decode(first?.value as Uint8Array | undefined)).toBe(
    'abcd',
  );
  await expect(reader?.read()).rejects.toThrow('terminated');
});

it('a body that breaks halfway closes at once when nobody reads it', async () => {
  const github = createFakeGithub({
    answer: () => ({ body: 'abcdefgh', stopHalfway: 'error' }),
  });
  const response = await github.fetch(
    'https://api.github.com/repos/acme/widgets',
  );

  // A short race, so that a body that never closes fails now and not at the test timeout.
  const result = await Promise.race([
    response.body?.cancel().then(() => 'closed'),
    new Promise((resolve) => setImmediate(resolve, 'hung')),
  ]);

  expect(result).toBe('closed');
});
