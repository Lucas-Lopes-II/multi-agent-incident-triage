// The link that GitHub gives for a log works as a credential for about a minute. These rules
// decide whether we may ask it, and nothing here can leak it: it only answers yes or no.

// Printable ASCII with no space. A URL parser silently drops or fixes tabs, line breaks and
// other characters, and what it fixes is not what GitHub sent.
const PLAIN_ASCII = /^[\x21-\x7e]+$/;
// A parser reads `https:///log` and `https:\\host` as a host too. We want exactly `https://host`.
const HTTPS_THEN_HOST = /^https:\/\/[^/\\]/i;

/**
 * The link as a string that is safe to ask, or nothing. It must be absolute, parsed without a
 * base, HTTPS, in plain ASCII, and without a user name or password.
 */
export function usableLogLink(value: string | null): string | undefined {
  if (
    value === null ||
    !PLAIN_ASCII.test(value) ||
    !HTTPS_THEN_HOST.test(value)
  ) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    return undefined;
  }
  return url.href;
}
