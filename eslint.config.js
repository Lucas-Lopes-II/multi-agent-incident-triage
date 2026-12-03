import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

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
);
