// The escapes that common JSON encoders write for the characters around a secret: Gson's \u003d,
// \u003e and \u0026, System.Text.Json's \u0022 and \u0027, and PHP's \/. The lookbehind keeps a
// long word of backslashes from being scanned again from each of them.
const JSON_ESCAPES = /(?<!\\)\\+(?:u00(2[267]|3[de])|\/)/gi;

/**
 * How \u0022 and \u0027 are read: `decoded`, where \\\u0022 is \", a quote inside a quoted value;
 * `bare`, always without backslashes; or `as-written`, which leaves them as they are.
 */
export type Quotes = 'decoded' | 'bare' | 'as-written';

/** The text with each of these escapes as one character, and where each character was written. */
export function readJsonEscapes(
  written: string,
  quotes: Quotes,
): { text: string; positions: Int32Array } {
  // One array, not pieces of text to join, because a log can hold millions of escapes. Bytes when
  // they are enough: the patterns are much faster on such a text.
  const inBytes = !/[\u0100-\uffff]/.test(written);
  const text = new (inBytes ? Uint8Array : Uint16Array)(written.length);
  const positions = new Int32Array(written.length + 1);
  let length = 0;
  let at = 0;
  const copyTo = (end: number) => {
    for (; at < end; at++) {
      positions[length] = at;
      text[length++] = written.charCodeAt(at);
    }
  };

  for (const { 0: escape, 1: hex, index } of written.matchAll(JSON_ESCAPES)) {
    const end = index + escape.length;
    const isQuote = hex === '22' || hex === '27';
    if (isQuote && quotes === 'as-written') continue;
    const isDecoded = isQuote && quotes === 'decoded';
    copyTo(index + (isDecoded ? keptBackslashes(written, index, end) : 0));
    positions[length] = at;
    text[length++] = hex === undefined ? 0x2f : parseInt(hex, 16);
    at = end;
  }
  copyTo(written.length);
  positions[length] = at;

  const bytes = Buffer.from(text.buffer, 0, length * text.BYTES_PER_ELEMENT);
  return {
    text: bytes.toString(inBytes ? 'latin1' : 'utf16le'),
    positions: positions.subarray(0, length + 1),
  };
}

/**
 * How many backslashes of an escaped quote are not a part of its escape. JSON inside JSON doubles
 * the one that is. In \u0027\\u0027\u0027, the shell's '\'', the first one is not.
 */
function keptBackslashes(written: string, start: number, end: number): number {
  const isInShell = /(?:^|[^\\])(\\u002[27])\\\1$/i;
  if (isInShell.test(written.slice(Math.max(0, end - 14), end))) return 1;
  let count = end - start - 'u0027'.length;
  while (count % 2 === 0) count /= 2;
  return (count - 1) / 2;
}
