const FIXED_VALUE_FIELDS = ['status', 'category', 'confidence'] as const;

/**
 * Puts the letter case of the three fields with fixed values right ("High" becomes "high"),
 * because a right answer written with other capitals would otherwise cost a second paid call
 * (FR-009). It lives here, not in the schema: the schema says exactly what we ask the model
 * for, and accepting other capitals is a separate step. Nothing else changes, and the answer
 * is untrusted, so any shape is accepted.
 */
export function lowerCaseFixedValues(answer: unknown): unknown {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    return answer;
  }
  const copy: Record<string, unknown> = { ...answer };
  for (const field of FIXED_VALUE_FIELDS) {
    const value = copy[field];
    if (typeof value === 'string') {
      copy[field] = value.toLowerCase();
    }
  }
  return copy;
}
