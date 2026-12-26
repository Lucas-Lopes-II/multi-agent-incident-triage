// The escapes that common JSON encoders write for the characters around a secret: Gson's \u003d,
// \u003e and \u0026, System.Text.Json's \u0022 and \u0027, and PHP's \/.
const CHARACTERS = new Map([
  ['u0022', '"'],
  ['u0026', '&'],
  ['u0027', "'"],
  ['u003d', '='],
  ['u003e', '>'],
]);

type Escape = { start: number; end: number; character: string };

/** The first of these escapes from a position on, after any number of backslashes. */
function findEscape(written: string, from: number): Escape | undefined {
  let start = written.indexOf('\\', from);
  while (start !== -1) {
    let end = start + 1;
    while (written[end] === '\\') end += 1;
    if (written[end] === '/') return { start, end: end + 1, character: '/' };

    const code = written[end] === 'u' ? written.slice(end, end + 5) : '';
    const character = CHARACTERS.get(code.toLowerCase());
    if (character !== undefined) {
      // A quote keeps its backslashes, so \u0022 reads as \". The patterns know that form, and a
      // quote inside a quoted value still doesn't look like the end of it.
      const isQuote = character === '"' || character === "'";
      return { start: isQuote ? end : start, end: end + 5, character };
    }
    start = written.indexOf('\\', end);
  }
  return undefined;
}

/** The text with each of these escapes as the one character that it stands for. */
export function withoutJsonEscapes(written: string): string {
  let escape = findEscape(written, 0);
  if (escape === undefined) return written;

  // One array, not pieces of text to join: a log can hold millions of escapes, and they would fill
  // the memory. Bytes when they are enough, because the patterns are much faster on such a text.
  const inBytes = !/[\u0100-\uffff]/.test(written);
  const plain = new (inBytes ? Uint8Array : Uint16Array)(written.length);
  let length = 0;
  let at = 0;
  while (at < written.length) {
    const end = escape?.start ?? written.length;
    while (at < end) plain[length++] = written.charCodeAt(at++);
    if (escape !== undefined) {
      plain[length++] = escape.character.charCodeAt(0);
      at = escape.end;
      escape = findEscape(written, at);
    }
  }
  return Buffer.from(
    plain.buffer,
    0,
    length * plain.BYTES_PER_ELEMENT,
  ).toString(inBytes ? 'latin1' : 'utf16le');
}

/**
 * Finds where a position of the plain text is in the written one. The positions must come in
 * ascending order, so that the text is read only once.
 */
export function writtenPositions(
  written: string,
  plain: string,
): (plainPosition: number) => number {
  if (plain === written) return (position) => position;

  let next = findEscape(written, 0);
  let removed = 0;
  return (plainPosition) => {
    while (next !== undefined && next.start - removed < plainPosition) {
      removed += next.end - next.start - 1;
      next = findEscape(written, next.end);
    }
    return plainPosition + removed;
  };
}
