// Decides whether the scopes that GitHub shows for a classic token are all read-only. It is a
// list of what we allow, not of what we forbid: a scope that we don't know, a new one too, is
// refused. The header is untrusted text, so anything odd is refused too.

// The server needs none of these. A classic token that can only read is enough for public
// repositories (plan, "GitHub"), so we accept a short choice of scopes that GitHub's "Scopes
// for OAuth apps" (read on 2026-12-19) describes as read-only. Every other scope is refused,
// even one that only reads, such as `read:packages`, `read:public_key`, `read:gpg_key` and
// `read:audit_log`: nothing here needs it. Some names sound harmless but are not: `repo:status`,
// `security_events`, `public_repo` and `gist` can write, `notifications` can mark threads and
// watch repositories, and `read:repo_hook` can ping a hook.
export const READ_ONLY_SCOPES: ReadonlySet<string> = new Set([
  'read:org',
  'read:user',
  'user:email',
  'read:project',
]);

// GitHub has about 35 scopes, so a header past this size is not one we know how to read.
const MAX_HEADER_LENGTH = 500;

/**
 * `header` is the value of `X-OAuth-Scopes`, or null when GitHub sent none. A token with no
 * scopes shown (no header, an empty one or only spaces) passes: a fine-grained token is
 * expected not to send it, but nobody has checked. Any other value passes only when every
 * item is on the list. An empty item, a repeated one, capitals and anything else that is not a
 * plain comma-separated list are refused.
 */
export function scopesAreReadOnly(header: string | null): boolean {
  if (header === null || /^ *$/.test(header)) return true;
  if (header.length > MAX_HEADER_LENGTH) return false;

  const seen = new Set<string>();
  for (const item of header.split(',')) {
    // Only spaces are removed, so a tab or a line break stays and the item is refused.
    const scope = item.replace(/^ +| +$/g, '');
    if (!READ_ONLY_SCOPES.has(scope) || seen.has(scope)) return false;
    seen.add(scope);
  }
  return true;
}
