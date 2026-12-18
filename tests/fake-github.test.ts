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
