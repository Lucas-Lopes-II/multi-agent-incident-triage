import { describe, expect, it } from 'vitest';
import { errorResult, successResult } from './result.ts';

// The gate's tests prove the codes, the messages and the size. These prove the shape.
describe('results', () => {
  it('send the same JSON as data and as text', () => {
    const result = successResult({ formatVersion: 1 });

    expect(JSON.parse(result.content[0].text)).toEqual(
      result.structuredContent,
    );
  });

  it('mark an error, and give a time to retry only when there is one', () => {
    const plain = errorResult({ code: 'a', message: 'Check.' });
    const timed = errorResult({
      code: 'a',
      message: 'Check.',
      retryAfterSeconds: 30,
    });

    expect(plain.isError).toBe(true);
    expect(JSON.parse(plain.content[0].text)).toEqual(plain.structuredContent);
    expect(plain.structuredContent).toEqual({
      formatVersion: 1,
      error: { code: 'a', message: 'Check.' },
    });
    expect(timed.structuredContent).toMatchObject({
      error: { retryAfterSeconds: 30 },
    });
  });
});
