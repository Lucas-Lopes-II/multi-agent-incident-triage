const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** The setting that holds the list, named in every error so the user knows what to fix. */
const SETTING = 'TRIAGE_REPOSITORIES';

export class RepositoryListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepositoryListError';
  }
}

/**
 * Plain ASCII `owner/name` only. Checking the characters before lowercasing keeps look-alikes
 * (such as the Kelvin sign) from becoming ASCII letters.
 */
function isPlainRepositoryName(value: string): boolean {
  const parts = value.split('/');
  if (parts.length !== 2) return false;
  const [owner = '', name = ''] = parts;
  return (
    OWNER.test(owner) &&
    NAME.test(name) &&
    name !== '.' &&
    name !== '..' &&
    !name.toLowerCase().endsWith('.git')
  );
}

/**
 * Reads the allowed repositories from the text of the setting. Any bad entry stops the
 * program, because a guessed list could allow a repository that nobody chose. The message
 * never repeats the entry, which could hold a secret pasted by mistake.
 */
export function parseRepositories(text: string): string[] {
  const entries = text.split(',').map((entry) => entry.trim());
  const seen = new Set<string>();

  for (const [index, entry] of entries.entries()) {
    if (!isPlainRepositoryName(entry)) {
      throw new RepositoryListError(
        `${SETTING} is invalid: entry ${String(index + 1)} must look like owner/name, with plain ` +
          `letters, digits, "-", "_" and "." only (the owner has no "."). A name cannot be ` +
          `"." or "..", end in ".git", or be longer than 39 (owner) or 100 (name) characters. ` +
          `Fix the setting and start again.`,
      );
    }
    const key = entry.toLowerCase();
    if (seen.has(key)) {
      throw new RepositoryListError(
        `${SETTING} is invalid: entry ${String(index + 1)} repeats an earlier repository. ` +
          `List each repository once.`,
      );
    }
    seen.add(key);
  }
  return entries;
}

/**
 * Looks a name up in the allowed list without letter case, as GitHub does. The answer is the
 * name as the settings spell it, or undefined. Only that spelling may reach a request.
 */
export function findAllowedRepository(
  allowed: readonly string[],
  requested: string,
): string | undefined {
  if (typeof requested !== 'string' || !isPlainRepositoryName(requested)) {
    return undefined;
  }
  const key = requested.toLowerCase();
  return allowed.find((name) => name.toLowerCase() === key);
}
