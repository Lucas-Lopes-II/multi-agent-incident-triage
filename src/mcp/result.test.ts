import { describe, expect, it } from 'vitest';
import { errorResult, successResult } from './result.ts';

describe('successResult', () => {
  it('sends the same JSON as data and as text', () => {
    const result = successResult({ formatVersion: 1, totalLines: 3 });

    expect(result.structuredContent).toEqual({
      formatVersion: 1,
      totalLines: 3,
    });
    expect(JSON.parse(result.content[0].text)).toEqual(
      result.structuredContent,
    );
    expect(result.isError).toBeUndefined();
  });
});

describe('errorResult', () => {
  it('is a result marked as an error, with a code and a message', () => {
    const result = errorResult({ code: 'not-found', message: 'Check the id.' });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      formatVersion: 1,
      error: { code: 'not-found', message: 'Check the id.' },
    });
    expect(JSON.parse(result.content[0].text)).toEqual(
      result.structuredContent,
    );
  });

  it('says when to try again, only when there is a time', () => {
    const result = errorResult({
      code: 'rate-limit',
      message: 'Wait.',
      retryAfterSeconds: 30,
    });

    expect(result.structuredContent).toMatchObject({
      error: { retryAfterSeconds: 30 },
    });
  });
});
