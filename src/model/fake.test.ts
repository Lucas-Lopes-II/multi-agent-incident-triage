import { describe, expect, it } from 'vitest';
import { ModelCallError, type ModelRequest } from './client.ts';
import { createFakeModel } from './fake.ts';

const request: ModelRequest = {
  system: 'Explain the log.',
  user: '<log>\n1\tok\n</log>',
};

describe('createFakeModel', () => {
  it('returns the scripted answers in order and records every request', async () => {
    const model = createFakeModel([
      { answer: { status: 'no failure found' } },
      { answer: 'not even JSON' },
    ]);

    await expect(model.explain(request)).resolves.toMatchObject({
      answer: { status: 'no failure found' },
    });
    await expect(model.explain(request)).resolves.toMatchObject({
      answer: 'not even JSON',
    });
    expect(model.requests).toEqual([request, request]);
  });

  it('fails a call the way the script says, such as a timeout', async () => {
    const timeout = new ModelCallError(
      'timeout',
      'The model did not answer within 60 seconds.',
      { retryable: true },
    );
    const model = createFakeModel([{ error: timeout }]);

    await expect(model.explain(request)).rejects.toBe(timeout);
  });

  it('fails loudly when a test makes more calls than it scripted', async () => {
    const model = createFakeModel([]);

    await expect(model.explain(request)).rejects.toThrow(/no reply left/);
  });
});
