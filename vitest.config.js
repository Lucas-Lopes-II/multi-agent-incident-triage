import { configDefaults, defineConfig } from 'vitest/config';

// It times the largest logs, and other tests at the same time would slow them down. So it runs
// after every other file, with the computer to itself.
const TIMED = 'tests/size.test.ts';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'main',
          // The failure zoo's toy projects run their own tests on GitHub Actions, and some fail on
          // purpose.
          exclude: [...configDefaults.exclude, 'evals/*/zoo/**', TIMED],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: 'size',
          include: [TIMED],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
