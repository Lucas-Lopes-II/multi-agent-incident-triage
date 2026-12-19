import { describe, expect, it } from 'vitest';

import { JobAnswer } from './answers.ts';

describe('JobAnswer', () => {
  it('keeps the three fields that we need and drops every other', () => {
    const parsed = JobAnswer.parse({
      id: 42,
      status: 'completed',
      url: 'https://api.github.com/repos/acme/widgets/actions/jobs/42',
      name: 'build',
      head_branch: 'a branch with a person in it',
      steps: [{ name: 'Run tests' }],
      runner_name: 'runner',
    });

    expect(Object.keys(parsed).sort()).toEqual(['id', 'status', 'url']);
  });

  it('refuses an answer that lacks a field', () => {
    expect(JobAnswer.safeParse({ id: 42, status: 'completed' }).success).toBe(
      false,
    );
  });
});
