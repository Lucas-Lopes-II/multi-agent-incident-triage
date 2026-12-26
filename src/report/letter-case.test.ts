import { describe, expect, it } from 'vitest';
import { lowerCaseFixedValues } from './letter-case.ts';
import { Category, Confidence, ModelAnswer } from './schema.ts';

describe('lowerCaseFixedValues', () => {
  it('FR-009: every fixed value is written in lower case, so the fix cannot break one', () => {
    const statuses = ModelAnswer.options.map(({ shape }) => shape.status.value);
    for (const value of [
      ...statuses,
      ...Category.options,
      ...Confidence.options,
    ]) {
      expect(value).toBe(value.toLowerCase());
    }
  });

  it('FR-009: lowers status, category and confidence, and nothing else', () => {
    const answer = {
      status: 'Failure Found',
      summary: 'The Install Failed.',
      confidence: 'HIGH',
      category: 'Test Failure',
      failedStep: 'Run NPM CI',
      cause: 'A Package Is Missing.',
      nextSteps: [{ action: 'Fix It', reason: 'Typo' }],
    };

    expect(lowerCaseFixedValues(answer)).toEqual({
      ...answer,
      status: 'failure found',
      confidence: 'high',
      category: 'test failure',
    });
  });

  it('FR-009: leaves a wrong value wrong, with its spaces and spelling', () => {
    const answer = {
      status: ' High ',
      confidence: 'Very High',
      category: 'Hi',
    };

    expect(lowerCaseFixedValues(answer)).toEqual({
      status: ' high ',
      confidence: 'very high',
      category: 'hi',
    });
  });

  it('FR-009: ignores a field that is not a string, and keeps an unknown key', () => {
    const answer = { status: 3, category: null, extra: 'Keep' };

    expect(lowerCaseFixedValues(answer)).toEqual(answer);
  });

  it('FR-009: gives back anything that is not an object as it is, without throwing', () => {
    for (const value of [null, undefined, 'High', 7, true, ['High'], []]) {
      expect(lowerCaseFixedValues(value)).toBe(value);
    }
  });

  it('FR-009: does not change the object it was given', () => {
    const answer = { status: 'Failure Found', confidence: 'High' };
    const copy = structuredClone(answer);

    const result = lowerCaseFixedValues(answer);

    expect(answer).toEqual(copy);
    expect(result).not.toBe(answer);
  });
});
