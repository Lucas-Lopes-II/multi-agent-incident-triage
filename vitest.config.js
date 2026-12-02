import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The failure zoo's toy projects run their own tests on GitHub Actions, and some fail on
    // purpose.
    exclude: [...configDefaults.exclude, 'evals/*/zoo/**'],
  },
});
