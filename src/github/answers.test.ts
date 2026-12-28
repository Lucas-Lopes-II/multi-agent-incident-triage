import { describe, expect, it } from 'vitest';

import { JobAnswer, RunAnswer } from './answers.ts';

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

describe('RunAnswer', () => {
  it('keeps only the ids of the two repositories, whose names hold a login', () => {
    const repository = (id: number) => ({
      id,
      full_name: 'jane-doe/widgets',
      owner: { login: 'jane-doe' },
    });
    const parsed = RunAnswer.parse({
      id: 1,
      workflow_id: 7,
      head_sha: 'abcdef0123456789abcdef0123456789abcdef01',
      created_at: '2026-12-20T10:00:00Z',
      repository: repository(1),
      head_repository: repository(2),
    });

    expect(parsed.repository).toEqual({ id: 1 });
    expect(parsed.head_repository).toEqual({ id: 2 });
  });
});
