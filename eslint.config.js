import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

const NETWORK_MODULES = [
  'http',
  'https',
  'http2',
  'net',
  'tls',
  'dgram',
  'undici',
];
const NETWORK_MODULE = `^(node:)?(${NETWORK_MODULES.join('|')})$`;
const NETWORK_MESSAGE =
  'Only src/github/client.ts may use the network, because it is the only file that holds the GitHub token.';

export default defineConfig(
  // The failure zoo's toy projects have their own lint setup, and one breaks it on purpose.
  { ignores: ['node_modules/', 'coverage/', 'evals/*/zoo/'] },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Plain JavaScript files, like this config, are outside tsconfig, so type-aware rules can't run on them.
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    // Only `src/github/client.ts` may call `fetch` or a network module itself, because it is
    // the only file that holds the GitHub token. This is a reminder for an honest mistake, not
    // a wall: it does not see `globalThis[name]`, a computed `import(name)`, `require`,
    // `child_process` or a package we don't install. The proof that no request leaves is the
    // security suite. Test files are left out: some start a local server.
    files: ['src/**/*.ts'],
    ignores: ['src/github/client.ts', 'src/**/*.test.ts'],
    rules: {
      // Only a use of the global is refused: `typeof fetch` as a type and a parameter named
      // `fetch` stay valid. `checkGlobalObject` also covers `globalThis.fetch`.
      'no-restricted-globals': [
        'error',
        {
          globals: [
            { name: 'fetch', message: NETWORK_MESSAGE },
            { name: 'WebSocket', message: NETWORK_MESSAGE },
          ],
          checkGlobalObject: true,
        },
      ],
      'no-restricted-imports': [
        'error',
        { patterns: [{ regex: NETWORK_MODULE, message: NETWORK_MESSAGE }] },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: `ImportExpression[source.value=/${NETWORK_MODULE}/]`,
          message: NETWORK_MESSAGE,
        },
      ],
    },
  },
);
