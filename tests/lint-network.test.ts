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

const refused: [string, string, string][] = [
  [
    'the global fetch',
    `export const get = () => fetch('x');`,
    'no-restricted-globals',
  ],
  [
    'WebSocket',
    `export const s = new WebSocket('wss://x');`,
    'no-restricted-globals',
  ],
  [
    'globalThis.fetch',
    `export const get = () => globalThis.fetch('x');`,
    'no-restricted-syntax',
  ],
  [
    'node:https',
    `import { request } from 'node:https';\nexport { request };`,
    'no-restricted-imports',
  ],
  [
    'undici, without node:',
    `import { fetch as f } from 'undici';\nexport { f };`,
    'no-restricted-imports',
  ],
  [
    'a dynamic import of node:http',
    `export const m = () => import('node:http');`,
    'no-restricted-syntax',
  ],
];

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
];

describe('the rule that keeps the network inside src/github/client.ts', () => {
  it.each(refused)('refuses %s', async (_name, code, rule) => {
    expect(await problems(code)).toEqual([rule]);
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
