/**
 * UTF-8 as the WHATWG Encoding Standard defines it, for the prelude's `TextEncoder` and `TextDecoder` and
 * for URL parsing. Decoding replaces each maximal invalid subpart with U+FFFD, as browsers do.
 */
import { String } from "effect";

/**
 * The first code point of `text`, undefined if it is empty. Encoding and URL parsing read one for every code point,
 * so it is the native number, not effect/String's Option.
 */
// oxlint-disable-next-line effecttsgo/prefer-effect-string -- read once per code point on the encoder's and URL parser's path: a number, not an Option each.
export const codePoint = (text: string): number | undefined => text.codePointAt(0);

/** The UTF-16 code unit at `index` of `text`, NaN past its end; native for the same reason as `codePoint`. */
// oxlint-disable-next-line effecttsgo/prefer-effect-string, effecttsgo/missing-pipeable-signature -- read once per code unit on the URL parser's path: a number, not an Option each, and no curried form.
export const codeUnitAt = (text: string, index: number): number => text.charCodeAt(index);

/** The UTF-8 bytes of `input`, a lone surrogate encoded as U+FFFD. */
export const encode = (input: string): Uint8Array => {
  const bytes: number[] = [];
  for (const char of input) {
    let code = codePoint(char) ?? 0xfffd;
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return Uint8Array.from(bytes);
};

/** The UTF-8 decoder of the Encoding Standard, without BOM handling. */
export const decode = (bytes: ArrayLike<number>): string => {
  const out: number[] = [];
  let code = 0;
  let needed = 0;
  let seen = 0;
  let lower = 0x80;
  let upper = 0xbf;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    if (needed === 0) {
      if (byte <= 0x7f) out.push(byte);
      else if (byte >= 0xc2 && byte <= 0xdf) {
        needed = 1;
        code = byte & 0x1f;
      } else if (byte >= 0xe0 && byte <= 0xef) {
        if (byte === 0xe0) lower = 0xa0;
        if (byte === 0xed) upper = 0x9f;
        needed = 2;
        code = byte & 0xf;
      } else if (byte >= 0xf0 && byte <= 0xf4) {
        if (byte === 0xf0) lower = 0x90;
        if (byte === 0xf4) upper = 0x8f;
        needed = 3;
        code = byte & 0x7;
      } else out.push(0xfffd);
      continue;
    }
    if (byte < lower || byte > upper) {
      // The sequence so far is one error, and this byte starts anew.
      code = needed = seen = 0;
      lower = 0x80;
      upper = 0xbf;
      out.push(0xfffd);
      i--;
      continue;
    }
    lower = 0x80;
    upper = 0xbf;
    code = (code << 6) | (byte & 0x3f);
    if (++seen === needed) {
      out.push(code);
      code = needed = seen = 0;
    }
  }
  if (needed !== 0) out.push(0xfffd);
  let text = "";
  for (let i = 0; i < out.length; i += 4096) text += String.String.fromCodePoint(...out.slice(i, i + 4096));
  return text;
};

/** `input` with every lone surrogate replaced by U+FFFD: the Web IDL `USVString` conversion. */
export const toUSVString = (input: string): string =>
  String.replace(input, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
