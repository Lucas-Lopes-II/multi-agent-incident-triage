// The link that GitHub gives for a log works as a credential for about a minute. This file
// returns it, or nothing. The caller must keep it out of every error and every log.

// Printable ASCII with no space and no backslash. A URL parser silently drops or fixes tabs,
// line breaks and other characters, and reads a backslash as a slash: what it fixes is not what
// GitHub sent.
const PLAIN_ASCII = /^[\x21-\x5b\x5d-\x7e]+$/;
// Exactly `https://host`. A parser also reads `https:///log` as a host, and `https://@host` or
// `https://:@host` as a link with an empty user name, so the first character after the slashes
// cannot be `/`, `@` or `:`.
const HTTPS_THEN_HOST = /^https:\/\/[^/@:]/i;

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
    // Not optional: the `TypeError` of `new URL()` holds the whole link in its `input`, so it
    // must be caught here and never reach an error that we show.
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    return undefined;
  }
  return url.href;
}
