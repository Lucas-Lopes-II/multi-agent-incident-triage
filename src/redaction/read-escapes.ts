/** A JSON escape after any number of backslashes, as in JSON inside JSON. A run of them is read once. */
const ESCAPE = /(?<!\\)\\+u([\dA-Fa-f]{4})/g;

const FOUR_DIGITS = /^[\dA-Fa-f]{4}$/;
const [LINE_FEED, RETURN, BACKSLASH, LETTER_U] = [10, 13, 92, 117];

/** Each escape as its character. Other backslashes stay, and so does one that is written \u005c. */
export function readEscapes(text: string): string {
  if (!text.includes('\\u')) return text;
  return text.replace(ESCAPE, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

/**
 * A text as it is read, to compare it with other texts: each escape is its character, and no
 * backslash counts, because \\\" is a quote in JSON inside JSON, or a backslash and a quote in JSON.
 * `starts` has where each character is in the original: at the first backslash, if it is a \u0026.
 * With `isDecoded` false, only the backslashes go, and \u0026 is u0026.
 */
export function readLog(original: string, isDecoded = true) {
  const codes = new Uint16Array(original.length);
  const starts = new Int32Array(original.length);
  let length = 0;
  let hasEscapes = false;
  for (let at = 0; at < original.length; at++) {
    let start = at;
    let code = original.charCodeAt(at);
    if (code === BACKSLASH) {
      do code = original.charCodeAt(++at);
      while (code === BACKSLASH);
      const hex = code === LETTER_U ? original.slice(at + 1, at + 5) : '';
      const isEscape = isDecoded && FOUR_DIGITS.test(hex);
      if (isEscape) code = parseInt(hex, 16);
      hasEscapes ||= isEscape;
      if (isEscape) at += 4;
      else start = at;
      // The end of the text, or a backslash that is written \u005c.
      if (start === original.length || code === BACKSLASH) continue;
      // No other character is a backslash here, so a written line break is never a real one.
      if (isEscape && (code === LINE_FEED || code === RETURN)) code = BACKSLASH;
    }
    codes[length] = code;
    starts[length] = start;
    length += 1;
  }
  const text = Buffer.from(codes.buffer, 0, 2 * length).toString('utf16le');
  return { text, starts: starts.subarray(0, length), hasEscapes };
}
