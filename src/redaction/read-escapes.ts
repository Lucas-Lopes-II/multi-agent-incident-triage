/** A JSON escape after any number of backslashes, as in JSON inside JSON. A run of them is read once. */
const ESCAPE = /(?<!\\)\\+u([\dA-Fa-f]{4})/g;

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
 */
export type Reading = {
  text: string;
  /** Where each character starts in the original: at the first backslash, if it is a \u0026. */
  starts: Int32Array;
};

export function readLog(original: string): Reading {
  const codes = new Uint16Array(original.length);
  const starts = new Int32Array(original.length);
  let length = 0;
  for (let at = 0; at < original.length; at++) {
    let start = at;
    let code = original.charCodeAt(at);
    if (code === BACKSLASH) {
      do code = original.charCodeAt(++at);
      while (code === BACKSLASH);
      const escaped = code === LETTER_U ? hexAt(original, at + 1) : undefined;
      if (escaped === undefined) start = at;
      else at += 4;
      code = escaped ?? code;
      // The end of the text, or a backslash that is written \u005c.
      if (start === original.length || code === BACKSLASH) continue;
      // No other character is a backslash here, so a written line break is never a real one.
      if (escaped === LINE_FEED || escaped === RETURN) code = BACKSLASH;
    }
    codes[length] = code;
    starts[length] = start;
    length += 1;
  }
  const text = Buffer.from(codes.buffer, 0, 2 * length).toString('utf16le');
  return { text, starts: starts.subarray(0, length) };
}

/** The number that four hex digits write, or nothing. It is called too often for a pattern. */
function hexAt(text: string, start: number): number | undefined {
  let number = 0;
  for (let at = start; at < start + 4; at++) {
    const code = text.charCodeAt(at);
    const letter = code | 32;
    if (code >= 48 && code <= 57) number = 16 * number + code - 48;
    else if (letter >= 97 && letter <= 102) number = 16 * number + letter - 87;
    else return;
  }
  return number;
}
