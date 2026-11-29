export type SecretKind =
  'private-key' | 'github-token' | 'aws-access-key' | 'google-api-key' | 'jwt';

export type SecretPattern = {
  kind: SecretKind;
  regex: RegExp;
};

// Private keys come first: they span lines, and their body must not be matched piece by piece.
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: 'private-key',
    // A key that is cut off is redacted to the end of the log: losing some log beats leaking a key.
    regex:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  {
    kind: 'github-token',
    // Classic tokens (ghp_, gho_, ghu_, ghs_, ghr_) and fine-grained ones (github_pat_).
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  },
  {
    kind: 'aws-access-key',
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
  },
  {
    kind: 'google-api-key',
    // The key can end with "-", where \b does not work, so a lookahead closes it instead.
    regex: /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: 'jwt',
    // Header and payload are base64url JSON, so both start with "eyJ" ('{"').
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  },
];
