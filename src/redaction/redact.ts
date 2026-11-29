import { SECRET_PATTERNS, type SecretKind } from './patterns.ts';

export type RedactionResult = {
  text: string;
  /** How many secrets of each kind were replaced. Kinds that were not found are left out. */
  counts: Partial<Record<SecretKind, number>>;
};

export function marker(kind: SecretKind): string {
  return `[REDACTED:${kind}]`;
}

/** Replaces every secret with a marker that names its kind, keeping the number of lines. */
export function redact(text: string): RedactionResult {
  const counts: Partial<Record<SecretKind, number>> = {};
  let redacted = text;

  for (const { kind, regex } of SECRET_PATTERNS) {
    redacted = redacted.replace(regex, (match) => {
      counts[kind] = (counts[kind] ?? 0) + 1;
      // One marker per line, so every later line keeps its original number (FR-004).
      return match.replace(/[^\r\n]+/g, marker(kind));
    });
  }

  return { text: redacted, counts };
}
