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
const NETWORK_MESSAGE =
  'Only src/github/client.ts may use the network, because it is the only file that holds the GitHub token.';
const withNodePrefix = (name) => [name, `node:${name}`];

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
    // Only `src/github/client.ts` may reach the network, because it is the only file that holds
    // the GitHub token. This is a reminder for an honest mistake, not a wall: it does not see
    // `globalThis[name]`, a computed `import(name)`, `require`, `child_process` or a package we
    // don't install. The proof that no request leaves is the security suite. Test files are
    // left out: some start a local server.
    files: ['src/**/*.ts'],
    ignores: ['src/github/client.ts', 'src/**/*.test.ts'],
    rules: {
      // Only a use of the global is refused: `typeof fetch` as a type and a parameter named
      // `fetch` stay valid.
      'no-restricted-globals': [
        'error',
        { name: 'fetch', message: NETWORK_MESSAGE },
        { name: 'WebSocket', message: NETWORK_MESSAGE },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: NETWORK_MODULES.flatMap(withNodePrefix),
              message: NETWORK_MESSAGE,
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: `MemberExpression[object.name="globalThis"][property.name="fetch"]`,
          message: NETWORK_MESSAGE,
        },
        {
          selector: `ImportExpression[source.value=/^(node:)?(${NETWORK_MODULES.join('|')})$/]`,
          message: NETWORK_MESSAGE,
        },
      ],
    },
  },
);
