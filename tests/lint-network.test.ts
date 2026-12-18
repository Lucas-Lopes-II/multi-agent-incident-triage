import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import tseslint from 'typescript-eslint';

// Lints small examples with the repository's real config. Type-aware rules are off because the
// examples are not files of the project, and this rule does not need types.
const eslint = new ESLint({
  overrideConfig: [
    { languageOptions: { parserOptions: { projectService: false } } },
    tseslint.configs.disableTypeChecked,
  ],
});

async function problems(code: string, filePath = 'src/example.ts') {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((m) => m.ruleId);
}

const refused: [string, string][] = [
  ['the global fetch', `export const get = () => fetch('x');`],
  ['WebSocket', `export const s = new WebSocket('wss://x');`],
  ['globalThis.fetch', `export const get = () => globalThis.fetch('x');`],
  [
    'globalThis.WebSocket',
    `export const s = new globalThis.WebSocket('wss://x');`,
  ],
];

// Written out here on purpose: the test must not read the config's own list.
const networkModules = [
  'http',
  'https',
  'http2',
  'net',
  'tls',
  'dgram',
  'undici',
];
const importForms = networkModules.flatMap((name): [string, string][] => [
  [`import of ${name}`, `import * as m from '${name}';\nexport { m };`],
  [
    `import of node:${name}`,
    `import * as m from 'node:${name}';\nexport { m };`,
  ],
  [`dynamic import of ${name}`, `export const m = () => import('${name}');`],
  [
    `dynamic import of node:${name}`,
    `export const m = () => import('node:${name}');`,
  ],
]);

const allowed: [string, string][] = [
  [
    'the type typeof fetch',
    `export interface Options {\n  fetch?: typeof fetch;\n}`,
  ],
  [
    'a parameter named fetch',
    `export const run = (fetch: (u: string) => string) => fetch('x');`,
  ],
  [
    'the Anthropic SDK',
    `import Anthropic from '@anthropic-ai/sdk';\nexport { Anthropic };`,
  ],
  [
    'node:fs',
    `import { readFile } from 'node:fs/promises';\nexport { readFile };`,
  ],
  [
    'our own folder called http',
    `import { a } from './http/errors.ts';\nexport { a };`,
  ],
  [
    'our own folder called net',
    `import { a } from '../net/lines.ts';\nexport { a };`,
  ],
  [
    'a package path that ends in http',
    `import { a } from 'some-pkg/http';\nexport { a };`,
  ],
];

describe('the rule that keeps the network inside src/github/client.ts', () => {
  it.each([...refused, ...importForms])('refuses %s', async (_name, code) => {
    expect(await problems(code)).toHaveLength(1);
  });

  it.each(allowed)('allows %s', async (_name, code) => {
    expect(await problems(code)).toEqual([]);
  });

  it('does not apply to src/github/client.ts', async () => {
    const code = `import { request } from 'node:https';\nexport const get = () => fetch('x');\nexport { request };`;
    expect(await problems(code, 'src/github/client.ts')).toEqual([]);
  });

  it('does not apply to test files, which may start a local server', async () => {
    const code = `import { createServer } from 'node:http';\nexport { createServer };`;
    expect(await problems(code, 'src/cli.test.ts')).toEqual([]);
  });
});
