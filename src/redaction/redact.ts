import {
  SECRET_PATTERNS,
  type SecretKind,
  type SecretPattern,
} from './patterns.ts';

export type RedactionResult = {
  text: string;
  /** How many secrets of each kind were replaced. Kinds that were not found are left out. */
  counts: Partial<Record<SecretKind, number>>;
};

export class RedactionError extends Error {
  constructor(cause: unknown) {
    // A fixed message: an error must never carry log text, which may hold the secret itself.
    super('Redaction failed, so the log was not used.', { cause });
    this.name = 'RedactionError';
  }
}

export function marker(kind: SecretKind): string {
  return `[REDACTED:${kind}]`;
}

/**
 * Replaces every secret with a marker that names its kind, keeping the number of lines.
 * It returns the whole redacted text or throws a RedactionError: never a partial result.
 */
export function redact(text: string): RedactionResult {
  try {
    const counts: Partial<Record<SecretKind, number>> = {};
    let redacted = text;

    for (const pattern of SECRET_PATTERNS) {
      const result = replaceSecrets(redacted, pattern);
      redacted = result.text;
      if (result.count > 0) {
        counts[pattern.kind] = (counts[pattern.kind] ?? 0) + result.count;
      }
    }

    return { text: redacted, counts };
  } catch (error) {
    throw new RedactionError(error);
  }
}

function replaceSecrets(
  text: string,
  { kind, regex }: SecretPattern,
): { text: string; count: number } {
  // matchAll needs the global flag (g), and the indices flag (d) gives the position of the
  // `secret` group, so patterns don't have to remember either.
  const search = new RegExp(regex, [...new Set(`${regex.flags}gd`)].join(''));
  let output = '';
  let end = 0;
  let count = 0;

  for (const match of text.matchAll(search)) {
    const [secretStart, secretEnd] = match.indices?.groups?.secret ?? [
      match.index,
      match.index + match[0].length,
    ];
    output +=
      text.slice(end, secretStart) +
      markLines(text.slice(secretStart, secretEnd), kind);
    end = secretEnd;
    count += 1;
  }

  return { text: output + text.slice(end), count };
}

// One marker per line, so every later line keeps its original number (FR-004).
function markLines(secret: string, kind: SecretKind): string {
  return secret.replace(/[^\r\n]+/g, marker(kind));
}
