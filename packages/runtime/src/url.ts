/**
 * `URL` and `URLSearchParams` as the WHATWG URL Standard defines them: its basic URL parser state by state,
 * the host parser with IPv4 and IPv6, the setters through the parser's state overrides, and
 * `application/x-www-form-urlencoded`. Tested against the web-platform-tests' URL data (`url.test.ts`).
 *
 * One part is approximated: domain to ASCII for a domain that is not ASCII. The standard runs UTS #46 with its
 * Unicode mapping table, which is large; here the mapping is NFKC with lowercasing, which agrees with it for
 * letters, digits, full-width forms and the dots, and its disallowed code points, joiner and bidi rules are
 * reduced to Unicode properties (`disallowed`, `joinersAllowed`, `bidiAllowed`). Punycode follows RFC 3492.
 * Domains that are ASCII, as almost every API's are, follow the standard exactly.
 */
import { Array, Option, pipe, Record, String } from "effect";
import { codePoint, codeUnitAt, decode, encode, toUSVString } from "./utf8.ts";

interface UrlRecord {
  scheme: string;
  username: string;
  password: string;
  /** Serialized: a domain, an IPv4 address, `[` an IPv6 address `]`, an opaque host, or empty. */
  host: string | null;
  port: number | null;
  /** Segments, or one string for an opaque path. */
  path: string[] | string;
  query: string | null;
  fragment: string | null;
}

type State =
  | "schemeStart"
  | "scheme"
  | "noScheme"
  | "specialRelativeOrAuthority"
  | "pathOrAuthority"
  | "relative"
  | "relativeSlash"
  | "specialAuthoritySlashes"
  | "specialAuthorityIgnoreSlashes"
  | "authority"
  | "host"
  | "hostname"
  | "port"
  | "file"
  | "fileSlash"
  | "fileHost"
  | "pathStart"
  | "path"
  | "opaquePath"
  | "query"
  | "fragment";

const specialSchemes: Record.ReadonlyRecord<string, number | null> = { ftp: 21, file: null, http: 80, https: 443, ws: 80, wss: 443 };
const isSpecialScheme = (scheme: string) => Record.has(specialSchemes, scheme);
const isSpecial = (url: UrlRecord) => isSpecialScheme(url.scheme);
const defaultPort = (scheme: string) => (isSpecialScheme(scheme) ? specialSchemes[scheme] : null);

// Percent-encode sets, as predicates on a code point.
type EncodeSet = (code: number) => boolean;
const c0Control: EncodeSet = (c) => c < 0x20 || c > 0x7e;
const fragmentSet: EncodeSet = (c) => c0Control(c) || c === 0x20 || c === 0x22 || c === 0x3c || c === 0x3e || c === 0x60;
const querySet: EncodeSet = (c) => c0Control(c) || c === 0x20 || c === 0x22 || c === 0x23 || c === 0x3c || c === 0x3e;
const specialQuerySet: EncodeSet = (c) => querySet(c) || c === 0x27;
const pathSet: EncodeSet = (c) => querySet(c) || c === 0x3f || c === 0x5e || c === 0x60 || c === 0x7b || c === 0x7d;
const userinfoSet: EncodeSet = (c) =>
  pathSet(c) || c === 0x2f || c === 0x3a || c === 0x3b || c === 0x3d || c === 0x40 || (c >= 0x5b && c <= 0x5d) || c === 0x7c;
const componentSet: EncodeSet = (c) => userinfoSet(c) || (c >= 0x24 && c <= 0x26) || c === 0x2b || c === 0x2c;
const formSet: EncodeSet = (c) => componentSet(c) || c === 0x21 || (c >= 0x27 && c <= 0x29) || c === 0x7e;

export const hex = (byte: number) => `%${String.padStart(String.toUpperCase(byte.toString(16)), 2, "0")}`;

/** `char`, one code point, percent-encoded as UTF-8 when it is in `set`. */
const encodeChar = (char: string, set: EncodeSet): string => {
  if (!set(codePoint(char) ?? 0)) return char;
  let out = "";
  for (const byte of encode(char)) out += hex(byte);
  return out;
};
const encodeString = (input: string, set: EncodeSet, spaceAsPlus = false): string => {
  let out = "";
  for (const char of input) out += spaceAsPlus && char === " " ? "+" : encodeChar(char, set);
  return out;
};

const isHexDigit = (code: number | undefined) =>
  code !== undefined && ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66));

/** The bytes of `input` as UTF-8 with each `%XX` decoded. */
const percentDecode = (input: Uint8Array): Uint8Array => {
  const out: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const byte = input[i] ?? 0;
    if (byte === 0x25 && isHexDigit(input[i + 1]) && isHexDigit(input[i + 2])) {
      out.push(Number.parseInt(String.String.fromCharCode(input[i + 1] ?? 0, input[i + 2] ?? 0), 16));
      i += 2;
    } else out.push(byte);
  }
  return Uint8Array.from(out);
};

const isAsciiAlpha = (c: string | undefined) => c !== undefined && /^[A-Za-z]$/.test(c);
const isAsciiDigit = (c: string | undefined) => c !== undefined && /^[0-9]$/.test(c);
const isWindowsDriveLetter = (s: string) => s.length === 2 && isAsciiAlpha(s[0]) && (s[1] === ":" || s[1] === "|");
const isNormalizedWindowsDriveLetter = (s: string) => s.length === 2 && isAsciiAlpha(s[0]) && s[1] === ":";
const startsWithWindowsDriveLetter = (chars: ReadonlyArray<string>, at: number) =>
  chars.length - at >= 2 &&
  isWindowsDriveLetter((chars[at] ?? "") + (chars[at + 1] ?? "")) &&
  (chars.length - at === 2 || ["/", "\\", "?", "#"].includes(chars[at + 2] ?? ""));
const isSingleDot = (s: string) => s === "." || String.toLowerCase(s) === "%2e";
const isDoubleDot = (s: string) => ["..", ".%2e", "%2e.", "%2e%2e"].includes(String.toLowerCase(s));

const hasOpaquePath = (url: UrlRecord) => typeof url.path === "string";
const segments = (url: UrlRecord): string[] => (typeof url.path === "string" ? [] : url.path);
const includesCredentials = (url: UrlRecord) => url.username !== "" || url.password !== "";
const cannotHaveCredentialsOrPort = (url: UrlRecord) => url.host === null || url.host === "" || url.scheme === "file";

const shorten = (url: UrlRecord) => {
  const path = segments(url);
  if (url.scheme === "file" && path.length === 1 && isNormalizedWindowsDriveLetter(path[0] ?? "")) return;
  path.pop();
};

// Hosts.

/** Whether `text` has a code point no host may contain. */
const hasForbiddenHostCodePoint = (text: string) => Array.some(Array.fromIterable(text), (char) => String.includes("\0\t\n\r #/:<>?@[\\]^|", char));
/** Whether `text` has a code point no domain may contain: those of hosts, C0 controls, `%` and DEL. */
const hasForbiddenDomainCodePoint = (text: string) =>
  Array.some(Array.fromIterable(text), (char) => hasForbiddenHostCodePoint(char) || (codePoint(char) ?? 0) <= 0x1f || char === "%" || codePoint(char) === 0x7f);

const parseIPv4Number = (input: string): number | undefined => {
  if (input === "") return undefined;
  let radix = 10;
  let digits = input;
  if (/^0[xX]/.test(digits)) {
    digits = String.slice(digits, 2);
    radix = 16;
  } else if (digits.length >= 2 && String.startsWith(digits, "0")) {
    digits = String.slice(digits, 1);
    radix = 8;
  }
  if (digits === "") return 0;
  const valid = radix === 10 ? /^[0-9]+$/ : radix === 16 ? /^[0-9A-Fa-f]+$/ : /^[0-7]+$/;
  return valid.test(digits) ? Number.parseInt(digits, radix) : undefined;
};

const endsInANumber = (input: string) => {
  const parts = String.split(input, ".");
  if (parts.at(-1) === "") {
    if (parts.length === 1) return false;
    parts.pop();
  }
  const last = parts.at(-1) ?? "";
  return (last !== "" && /^[0-9]+$/.test(last)) || parseIPv4Number(last) !== undefined;
};

const parseIPv4 = (input: string): number | undefined => {
  const parts = String.split(input, ".");
  if (parts.at(-1) === "" && parts.length > 1) parts.pop();
  if (parts.length > 4) return undefined;
  const numbers: number[] = [];
  for (const part of parts) {
    const number = parseIPv4Number(part);
    if (number === undefined) return undefined;
    numbers.push(number);
  }
  const last = numbers.pop() ?? 0;
  if (Array.some(numbers, (number) => number > 255) || last >= 256 ** (4 - numbers.length)) return undefined;
  return Array.reduce(numbers, last, (address, number, index) => address + number * 256 ** (3 - index));
};

const serializeIPv4 = (address: number) =>
  Array.join(Array.map([3, 2, 1, 0], (shift) => `${Math.floor(address / 256 ** shift) % 256}`), ".");

const parseIPv6 = (input: string): number[] | undefined => {
  const address = [0, 0, 0, 0, 0, 0, 0, 0];
  let pieceIndex = 0;
  let compress: number | null = null;
  const chars = Array.fromIterable(input);
  let pointer = 0;
  const at = (i: number) => {
    const char = chars[i];
    return char === undefined ? undefined : codePoint(char);
  };
  if (chars[0] === ":") {
    if (chars[1] !== ":") return undefined;
    pointer += 2;
    compress = ++pieceIndex;
  }
  while (pointer < chars.length) {
    if (pieceIndex === 8) return undefined;
    if (chars[pointer] === ":") {
      if (compress !== null) return undefined;
      pointer++;
      compress = ++pieceIndex;
      continue;
    }
    let value = 0;
    let length = 0;
    while (length < 4 && isHexDigit(at(pointer))) {
      value = value * 0x10 + Number.parseInt(chars[pointer] ?? "0", 16);
      pointer++;
      length++;
    }
    if (chars[pointer] === ".") {
      if (length === 0) return undefined;
      pointer -= length;
      if (pieceIndex > 6) return undefined;
      let numbersSeen = 0;
      while (pointer < chars.length) {
        let ipv4Piece: number | null = null;
        if (numbersSeen > 0) {
          if (chars[pointer] === "." && numbersSeen < 4) pointer++;
          else return undefined;
        }
        if (!isAsciiDigit(chars[pointer])) return undefined;
        while (isAsciiDigit(chars[pointer])) {
          const number = Number(chars[pointer]);
          if (ipv4Piece === null) ipv4Piece = number;
          else if (ipv4Piece === 0) return undefined;
          else ipv4Piece = ipv4Piece * 10 + number;
          if (ipv4Piece > 255) return undefined;
          pointer++;
        }
        address[pieceIndex] = (address[pieceIndex] ?? 0) * 0x100 + (ipv4Piece ?? 0);
        numbersSeen++;
        if (numbersSeen === 2 || numbersSeen === 4) pieceIndex++;
      }
      if (numbersSeen !== 4) return undefined;
      break;
    } else if (chars[pointer] === ":") {
      pointer++;
      if (pointer >= chars.length) return undefined;
    } else if (pointer < chars.length) return undefined;
    address[pieceIndex] = value;
    pieceIndex++;
  }
  if (compress !== null) {
    let swaps = pieceIndex - compress;
    pieceIndex = 7;
    while (pieceIndex !== 0 && swaps > 0) {
      const swapped = address[compress + swaps - 1] ?? 0;
      address[compress + swaps - 1] = address[pieceIndex] ?? 0;
      address[pieceIndex] = swapped;
      pieceIndex--;
      swaps--;
    }
  } else if (pieceIndex !== 8) return undefined;
  return address;
};

const serializeIPv6 = (address: ReadonlyArray<number>) => {
  // The first longest run of two or more zero pieces is compressed.
  let compress: number | null = null;
  let longest = 1;
  for (let i = 0; i < 8; ) {
    let end = i;
    while (end < 8 && address[end] === 0) end++;
    if (end - i > longest) {
      longest = end - i;
      compress = i;
    }
    i = end === i ? i + 1 : end;
  }
  let out = "";
  let ignore0 = false;
  for (let i = 0; i < 8; i++) {
    if (ignore0 && address[i] === 0) continue;
    ignore0 = false;
    if (compress === i) {
      out += i === 0 ? "::" : ":";
      ignore0 = true;
      continue;
    }
    out += (address[i] ?? 0).toString(16);
    if (i !== 7) out += ":";
  }
  return out;
};

// Punycode (RFC 3492), for the labels of a domain.
const base = 36;
const tMin = 1;
const tMax = 26;
const adapt = (delta: number, points: number, first: boolean) => {
  let d = first ? Math.floor(delta / 700) : delta >> 1;
  d += Math.floor(d / points);
  let k = 0;
  while (d > ((base - tMin) * tMax) >> 1) {
    d = Math.floor(d / (base - tMin));
    k += base;
  }
  return k + Math.floor(((base - tMin + 1) * d) / (d + 38));
};
const digit = (d: number) => String.String.fromCharCode(d + 22 + 75 * (d < 26 ? 1 : 0));

const punycodeEncode = (label: string): string => {
  const input = Array.map(Array.fromIterable(label), (char) => codePoint(char) ?? 0);
  let out = Array.join(Array.map(Array.filter(input, (code) => code < 0x80), (code) => String.String.fromCharCode(code)), "");
  const basic = out.length;
  let handled = basic;
  if (basic > 0) out += "-";
  let n = 0x80;
  let delta = 0;
  let bias = 72;
  while (handled < input.length) {
    const m = Math.min(...Array.filter(input, (code) => code >= n));
    delta += (m - n) * (handled + 1);
    n = m;
    for (const code of input) {
      if (code < n) delta++;
      if (code !== n) continue;
      let q = delta;
      for (let k = base; ; k += base) {
        const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
        if (q < t) break;
        out += digit(t + ((q - t) % (base - t)));
        q = Math.floor((q - t) / (base - t));
      }
      out += digit(q);
      bias = adapt(delta, handled + 1, handled === basic);
      delta = 0;
      handled++;
    }
    delta++;
    n++;
  }
  return out;
};

const punycodeDecode = (input: string): string | undefined => {
  const out: number[] = [];
  const dash = Option.getOrElse(String.lastIndexOf(input, "-"), () => -1);
  for (let i = 0; i < Math.max(dash, 0); i++) {
    const code = codeUnitAt(input, i);
    if (code >= 0x80) return undefined;
    out.push(code);
  }
  let n = 0x80;
  let bias = 72;
  let i = 0;
  for (let index = dash > 0 ? dash + 1 : 0; index < input.length; ) {
    const old = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (index >= input.length) return undefined;
      const code = codeUnitAt(input, index++);
      const d = code >= 0x30 && code <= 0x39 ? code - 22 : code >= 0x41 && code <= 0x5a ? code - 0x41 : code >= 0x61 && code <= 0x7a ? code - 0x61 : base;
      if (d >= base) return undefined;
      i += d * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (d < t) break;
      w *= base - t;
    }
    bias = adapt(i - old, out.length + 1, old === 0);
    n += Math.floor(i / (out.length + 1));
    i %= out.length + 1;
    if (n > 0x10ffff) return undefined;
    out.splice(i++, 0, n);
  }
  return String.String.fromCodePoint(...out);
};

/** Code points UTS #46 maps to nothing. */
const ignoredCodePoints: ReadonlyArray<readonly [number, number]> = [
  [0xad, 0xad], [0x34f, 0x34f], [0x180b, 0x180f], [0x200b, 0x200b], [0x2060, 0x2064], [0x206a, 0x206f],
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0x1bca0, 0x1bca3], [0xe0100, 0xe01ef],
];
const removeIgnored = (text: string) =>
  Array.join(
    Array.filter(Array.fromIterable(text), (char) => {
      const code = codePoint(char) ?? 0;
      return !Array.some(ignoredCodePoints, ([from, to]) => code >= from && code <= to);
    }),
    "",
  );

/**
 * Code points UTS #46 disallows: controls, format characters (the joiners aside, see `joinersAllowed`),
 * surrogates, private use and unassigned ones (noncharacters among them), separators, U+FFFD (what invalid
 * UTF-8 decodes to), the dot leaders NFKC turns into dots, and ideographic description characters.
 */
const disallowed = /(?![\u200C\u200D])[\p{C}\p{Z}\uFFFD\u2024-\u2026\u2FF0-\u2FFF]/u;

/** CheckJoiners, reduced: a joiner follows a virama or other combining mark, or (ZWNJ) an Arabic-script letter. */
const joinersAllowed = (label: string) =>
  !/(?<![\p{Mn}\p{Mc}])\u200D|(?<![\p{Mn}\p{Mc}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Nko}\p{Script=Mandaic}\p{Script=Adlam}])\u200C/u.test(label);

const rightToLeft = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}]/u;

/** CheckBidi, reduced: a label with right-to-left letters starts with one and has no letters of other scripts. */
const bidiAllowed = (label: string) =>
  !rightToLeft.test(label) || (rightToLeft.test(String.String.fromCodePoint(codePoint(label) ?? 0)) && !/(?![\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}])\p{L}/u.test(label));

const isAscii = (text: string) => Array.every(Array.fromIterable(text), (char) => (codePoint(char) ?? 0) < 0x80);

/**
 * Domain to ASCII. An ASCII domain is lowercased, as the standard does. Any other is mapped (see the top),
 * and its labels Punycode-encoded; a label already in Punycode must decode to a mapped, non-ASCII label.
 */
const domainToAscii = (domain: string): string | undefined => {
  if (isAscii(domain)) return String.toLowerCase(domain);
  const mapped = pipe(removeIgnored(domain), String.normalize("NFKC"), String.toLowerCase, String.normalize("NFC"), String.replace(/[\u3002\uFF0E\uFF61]/g, "."));
  if (disallowed.test(removeIgnored(domain)) || disallowed.test(mapped)) return undefined;
  const labels = Array.map(String.split(mapped, "."), (label) => {
    if (!joinersAllowed(label) || !bidiAllowed(label)) return undefined;
    if (!String.startsWith(label, "xn--")) return isAscii(label) ? label : `xn--${punycodeEncode(label)}`;
    const decoded = punycodeDecode(String.slice(label, 4));
    if (decoded === undefined || decoded === "" || isAscii(decoded) || disallowed.test(decoded)) return undefined;
    return String.toLowerCase(String.normalize("NFC")(decoded)) === decoded && !hasForbiddenDomainCodePoint(decoded) ? label : undefined;
  });
  const valid = Array.filter(labels, (label) => label !== undefined);
  if (valid.length !== labels.length) return undefined;
  const ascii = Array.join(valid, ".");
  return ascii === "" ? undefined : ascii;
};

const parseOpaqueHost = (input: string): string | undefined =>
  hasForbiddenHostCodePoint(input) ? undefined : encodeString(input, c0Control);

const parseHost = (input: string, isOpaque: boolean): string | undefined => {
  if (String.startsWith(input, "[")) {
    if (!String.endsWith(input, "]")) return undefined;
    const address = parseIPv6(String.slice(input, 1, -1));
    return address === undefined ? undefined : `[${serializeIPv6(address)}]`;
  }
  if (isOpaque) return parseOpaqueHost(input);
  const domain = decode(percentDecode(encode(input)));
  const ascii = domainToAscii(domain);
  if (ascii === undefined || hasForbiddenDomainCodePoint(ascii)) return undefined;
  if (endsInANumber(ascii)) {
    const address = parseIPv4(ascii);
    return address === undefined ? undefined : serializeIPv4(address);
  }
  return ascii;
};

// The basic URL parser.

/** `input` without leading and trailing C0 controls and spaces. */
const trimControlAndSpace = (input: string) => {
  const kept = (char: string | undefined) => char !== undefined && codeUnitAt(char, 0) > 0x20;
  let start = 0;
  let end = input.length;
  while (start < end && !kept(input[start])) start++;
  while (end > start && !kept(input[end - 1])) end--;
  return String.slice(input, start, end);
};

const emptyRecord = (): UrlRecord => ({
  scheme: "",
  username: "",
  password: "",
  host: null,
  port: null,
  path: [],
  query: null,
  fragment: null,
});

/**
 * The basic URL parser: a new record from `input` against `base`, or with `override`, `url` changed in place
 * from that state on, as the setters do. Undefined is failure.
 */
const parse = (input: string, base: UrlRecord | null, url?: UrlRecord, override?: State): UrlRecord | undefined => {
  let text = url === undefined ? trimControlAndSpace(input) : input;
  text = String.replace(text, /[\t\n\r]/g, "");
  const record = url ?? emptyRecord();
  const chars = Array.fromIterable(text);
  let state: State = override ?? "schemeStart";
  let buffer = "";
  let atSignSeen = false;
  let insideBrackets = false;
  let passwordTokenSeen = false;
  const remainingStartsWith = (pointer: number, prefix: string) => Array.join(chars.slice(pointer + 1, pointer + 1 + prefix.length), "") === prefix;

  for (let pointer = 0; ; pointer++) {
    const c = chars[pointer];
    const special = isSpecial(record);
    switch (state) {
      case "schemeStart":
        if (isAsciiAlpha(c)) {
          buffer += c === undefined ? undefined : String.toLowerCase(c);
          state = "scheme";
        } else if (override === undefined) {
          state = "noScheme";
          pointer--;
        } else return undefined;
        break;
      case "scheme":
        if (c !== undefined && /^[A-Za-z0-9+\-.]$/.test(c)) buffer += String.toLowerCase(c);
        else if (c === ":") {
          if (override !== undefined) {
            if (isSpecialScheme(record.scheme) !== isSpecialScheme(buffer)) return record;
            if ((includesCredentials(record) || record.port !== null) && buffer === "file") return record;
            if (record.scheme === "file" && record.host === "") return record;
          }
          record.scheme = buffer;
          if (override !== undefined) {
            if (record.port === defaultPort(record.scheme)) record.port = null;
            return record;
          }
          buffer = "";
          if (record.scheme === "file") state = "file";
          else if (isSpecial(record) && base !== null && base.scheme === record.scheme) state = "specialRelativeOrAuthority";
          else if (isSpecial(record)) state = "specialAuthoritySlashes";
          else if (remainingStartsWith(pointer, "/")) {
            state = "pathOrAuthority";
            pointer++;
          } else {
            record.path = "";
            state = "opaquePath";
          }
        } else if (override === undefined) {
          buffer = "";
          state = "noScheme";
          pointer = -1;
        } else return undefined;
        break;
      case "noScheme":
        if (base === null || (hasOpaquePath(base) && c !== "#")) return undefined;
        if (hasOpaquePath(base) && c === "#") {
          record.scheme = base.scheme;
          record.path = base.path;
          record.query = base.query;
          record.fragment = "";
          state = "fragment";
        } else {
          state = base.scheme === "file" ? "file" : "relative";
          pointer--;
        }
        break;
      case "specialRelativeOrAuthority":
        if (c === "/" && remainingStartsWith(pointer, "/")) {
          state = "specialAuthorityIgnoreSlashes";
          pointer++;
        } else {
          state = "relative";
          pointer--;
        }
        break;
      case "pathOrAuthority":
        if (c === "/") state = "authority";
        else {
          state = "path";
          pointer--;
        }
        break;
      case "relative": {
        const from = base as UrlRecord;
        record.scheme = from.scheme;
        if (c === "/" || (isSpecial(record) && c === "\\")) state = "relativeSlash";
        else {
          record.username = from.username;
          record.password = from.password;
          record.host = from.host;
          record.port = from.port;
          record.path = segments(from).slice();
          record.query = from.query;
          if (c === "?") {
            record.query = "";
            state = "query";
          } else if (c === "#") {
            record.fragment = "";
            state = "fragment";
          } else if (c !== undefined) {
            record.query = null;
            shorten(record);
            state = "path";
            pointer--;
          }
        }
        break;
      }
      case "relativeSlash":
        if (special && (c === "/" || c === "\\")) state = "specialAuthorityIgnoreSlashes";
        else if (c === "/") state = "authority";
        else {
          const from = base as UrlRecord;
          record.username = from.username;
          record.password = from.password;
          record.host = from.host;
          record.port = from.port;
          state = "path";
          pointer--;
        }
        break;
      case "specialAuthoritySlashes":
        if (c === "/" && remainingStartsWith(pointer, "/")) {
          state = "specialAuthorityIgnoreSlashes";
          pointer++;
        } else {
          state = "specialAuthorityIgnoreSlashes";
          pointer--;
        }
        break;
      case "specialAuthorityIgnoreSlashes":
        if (c !== "/" && c !== "\\") {
          state = "authority";
          pointer--;
        }
        break;
      case "authority":
        if (c === "@") {
          if (atSignSeen) buffer = `%40${buffer}`;
          atSignSeen = true;
          for (const char of buffer) {
            if (char === ":" && !passwordTokenSeen) {
              passwordTokenSeen = true;
              continue;
            }
            if (passwordTokenSeen) record.password += encodeChar(char, userinfoSet);
            else record.username += encodeChar(char, userinfoSet);
          }
          buffer = "";
        } else if (c === undefined || c === "/" || c === "?" || c === "#" || (special && c === "\\")) {
          if (atSignSeen && buffer === "") return undefined;
          pointer -= Array.fromIterable(buffer).length + 1;
          buffer = "";
          state = "host";
        } else buffer += c;
        break;
      case "host":
      case "hostname":
        if (override !== undefined && record.scheme === "file") {
          pointer--;
          state = "fileHost";
        } else if (c === ":" && !insideBrackets) {
          if (buffer === "") return undefined;
          if (override === "hostname") return undefined;
          const host = parseHost(buffer, !special);
          if (host === undefined) return undefined;
          record.host = host;
          buffer = "";
          state = "port";
        } else if (c === undefined || c === "/" || c === "?" || c === "#" || (special && c === "\\")) {
          pointer--;
          if (special && buffer === "") return undefined;
          if (override !== undefined && buffer === "" && (includesCredentials(record) || record.port !== null)) return undefined;
          const host = parseHost(buffer, !special);
          if (host === undefined) return undefined;
          record.host = host;
          buffer = "";
          state = "pathStart";
          if (override !== undefined) return record;
        } else {
          if (c === "[") insideBrackets = true;
          if (c === "]") insideBrackets = false;
          buffer += c;
        }
        break;
      case "port":
        if (isAsciiDigit(c)) buffer += c;
        else if (c === undefined || c === "/" || c === "?" || c === "#" || (special && c === "\\") || override !== undefined) {
          if (buffer !== "") {
            const port = Number.parseInt(buffer, 10);
            if (port > 65535) return undefined;
            record.port = port === defaultPort(record.scheme) ? null : port;
            buffer = "";
            if (override !== undefined) return record;
          }
          if (override !== undefined) return undefined;
          state = "pathStart";
          pointer--;
        } else return undefined;
        break;
      case "file":
        record.scheme = "file";
        record.host = "";
        if (c === "/" || c === "\\") state = "fileSlash";
        else if (base !== null && base.scheme === "file") {
          record.host = base.host;
          record.path = segments(base).slice();
          record.query = base.query;
          if (c === "?") {
            record.query = "";
            state = "query";
          } else if (c === "#") {
            record.fragment = "";
            state = "fragment";
          } else if (c !== undefined) {
            record.query = null;
            if (!startsWithWindowsDriveLetter(chars, pointer)) shorten(record);
            else record.path = [];
            state = "path";
            pointer--;
          }
        } else {
          state = "path";
          pointer--;
        }
        break;
      case "fileSlash":
        if (c === "/" || c === "\\") state = "fileHost";
        else {
          if (base !== null && base.scheme === "file") {
            record.host = base.host;
            const first = segments(base)[0];
            if (!startsWithWindowsDriveLetter(chars, pointer) && first !== undefined && isNormalizedWindowsDriveLetter(first)) {
              segments(record).push(first);
            }
          }
          state = "path";
          pointer--;
        }
        break;
      case "fileHost":
        if (c === undefined || c === "/" || c === "\\" || c === "?" || c === "#") {
          pointer--;
          if (override === undefined && isWindowsDriveLetter(buffer)) state = "path";
          else if (buffer === "") {
            record.host = "";
            if (override !== undefined) return record;
            state = "pathStart";
          } else {
            let host = parseHost(buffer, !special);
            if (host === undefined) return undefined;
            if (host === "localhost") host = "";
            record.host = host;
            if (override !== undefined) return record;
            buffer = "";
            state = "pathStart";
          }
        } else buffer += c;
        break;
      case "pathStart":
        if (special) {
          state = "path";
          if (c !== "/" && c !== "\\") pointer--;
        } else if (override === undefined && c === "?") {
          record.query = "";
          state = "query";
        } else if (override === undefined && c === "#") {
          record.fragment = "";
          state = "fragment";
        } else if (c !== undefined) {
          state = "path";
          if (c !== "/") pointer--;
        } else if (override !== undefined && record.host === null) segments(record).push("");
        break;
      case "path":
        if (c === undefined || c === "/" || (special && c === "\\") || (override === undefined && (c === "?" || c === "#"))) {
          const slash = c === "/" || (special && c === "\\");
          if (isDoubleDot(buffer)) {
            shorten(record);
            if (!slash) segments(record).push("");
          } else if (isSingleDot(buffer) && !slash) segments(record).push("");
          else if (!isSingleDot(buffer)) {
            if (record.scheme === "file" && segments(record).length === 0 && isWindowsDriveLetter(buffer)) buffer = `${buffer[0]}:`;
            segments(record).push(buffer);
          }
          buffer = "";
          if (c === "?") {
            record.query = "";
            state = "query";
          }
          if (c === "#") {
            record.fragment = "";
            state = "fragment";
          }
        } else buffer += encodeChar(c, pathSet);
        break;
      case "opaquePath":
        if (c === "?") {
          record.query = "";
          state = "query";
        } else if (c === "#") {
          record.fragment = "";
          state = "fragment";
        } else if (c === " ") {
          const next = chars[pointer + 1];
          record.path += next === "?" || next === "#" ? "%20" : " ";
        } else if (c !== undefined) record.path += encodeChar(c, c0Control);
        break;
      case "query":
        if ((override === undefined && c === "#") || c === undefined) {
          record.query = (record.query ?? "") + encodeString(buffer, special ? specialQuerySet : querySet);
          buffer = "";
          if (c === "#") {
            record.fragment = "";
            state = "fragment";
          }
        } else buffer += c;
        break;
      case "fragment":
        if (c !== undefined) record.fragment = (record.fragment ?? "") + encodeChar(c, fragmentSet);
        break;
    }
    if (pointer >= chars.length) break;
  }
  return record;
};

const serializePath = (url: UrlRecord) =>
  typeof url.path === "string" ? url.path : Array.join(Array.map(url.path, (segment) => `/${segment}`), "");

const serialize = (url: UrlRecord, excludeFragment = false): string => {
  let out = `${url.scheme}:`;
  if (url.host !== null) {
    out += "//";
    if (includesCredentials(url)) {
      out += url.username;
      if (url.password !== "") out += `:${url.password}`;
      out += "@";
    }
    out += url.host;
    if (url.port !== null) out += `:${url.port}`;
  }
  if (url.host === null && typeof url.path !== "string" && url.path.length > 1 && url.path[0] === "") out += "/.";
  out += serializePath(url);
  if (url.query !== null) out += `?${url.query}`;
  if (!excludeFragment && url.fragment !== null) out += `#${url.fragment}`;
  return out;
};

const origin = (url: UrlRecord): string => {
  if (url.scheme === "blob") {
    const inner = parse(serializePath(url), null);
    return inner !== undefined && (inner.scheme === "http" || inner.scheme === "https") ? origin(inner) : "null";
  }
  if (["ftp", "http", "https", "ws", "wss"].includes(url.scheme)) {
    return `${url.scheme}://${url.host ?? ""}${url.port === null ? "" : `:${url.port}`}`;
  }
  return "null";
};

// application/x-www-form-urlencoded.

type Pairs = [string, string][];

/** The application/x-www-form-urlencoded parser, on bytes as the standard has it: `formData()` reads a body with it. */
export const parseUrlencoded = (input: Uint8Array): Pairs => {
  const pairs: Pairs = [];
  const text = (part: Uint8Array) => decode(percentDecode(part.map((byte) => (byte === 0x2b ? 0x20 : byte))));
  let start = 0;
  for (let end = 0; end <= input.length; end++) {
    if (end < input.length && input[end] !== 0x26) continue;
    const sequence = input.subarray(start, end);
    start = end + 1;
    if (sequence.length === 0) continue;
    const equals = sequence.indexOf(0x3d);
    pairs.push(equals === -1 ? [text(sequence), ""] : [text(sequence.subarray(0, equals)), text(sequence.subarray(equals + 1))]);
  }
  return pairs;
};

const parseForm = (input: string): Pairs => parseUrlencoded(encode(input));

const serializeForm = (pairs: Pairs) =>
  Array.join(Array.map(pairs, ([name, value]) => `${encodeString(name, formSet, true)}=${encodeString(value, formSet, true)}`), "&");

const usv = (value: unknown) => toUSVString(typeof value === "string" ? value : value instanceof URL ? value.href : `${value as string}`);

const records = new WeakMap<URL, UrlRecord>();
// A URL's own search params, kept in step with it; set by `URLSearchParams`'s static block.
let linkParams: (url: URL, query: string | null) => URLSearchParams;
let replaceParams: (params: URLSearchParams, query: string | null) => void;

class URLSearchParams {
  #pairs: Pairs = [];
  /** The URL whose query these are, kept in step. */
  #url: URL | null = null;

  constructor(init: string | URLSearchParams | Iterable<readonly [string, string]> | Record.ReadonlyRecord<string, string> = "") {
    if ((typeof init === "object" && init !== null) || typeof init === "function") {
      if (typeof (init as Partial<Iterable<unknown>>)[Symbol.iterator] === "function") {
        for (const pair of init as Iterable<ReadonlyArray<unknown>>) {
          const items = [...pair];
          if (items.length !== 2) throw new TypeError("Each pair of a URLSearchParams init must have exactly two items");
          this.#pairs.push([usv(items[0]), usv(items[1])]);
        }
      } else {
        const entries = new Map<string, string>();
        const record = init as Record.ReadonlyRecord<string, unknown>;
        for (const name of Record.keys(record)) entries.set(usv(name), usv(record[name]));
        this.#pairs = [...entries];
      }
    } else {
      const text = usv(init);
      this.#pairs = parseForm(String.startsWith(text, "?") ? String.slice(text, 1) : text);
    }
  }

  static {
    linkParams = (url, query) => {
      const params = new URLSearchParams();
      params.#pairs = query === null ? [] : parseForm(query);
      params.#url = url;
      return params;
    };
    replaceParams = (params, query) => {
      params.#pairs = query === null ? [] : parseForm(query);
    };
  }

  #update() {
    if (this.#url === null) return;
    const record = records.get(this.#url);
    if (record === undefined) return;
    const query = serializeForm(this.#pairs);
    record.query = query === "" ? null : query;
  }

  get size(): number {
    return this.#pairs.length;
  }

  append(name: string, value: string): void {
    this.#pairs.push([usv(name), usv(value)]);
    this.#update();
  }

  delete(name: string, value?: string): void {
    const key = usv(name);
    const only = value === undefined ? undefined : usv(value);
    this.#pairs = Array.filter(this.#pairs, ([n, v]) => n !== key || (only !== undefined && v !== only));
    this.#update();
  }

  get(name: string): string | null {
    const key = usv(name);
    return Option.getOrNull(Option.map(Array.findFirst(this.#pairs, ([n]) => n === key), ([, v]) => v));
  }

  getAll(name: string): string[] {
    const key = usv(name);
    return Array.map(Array.filter(this.#pairs, ([n]) => n === key), ([, v]) => v);
  }

  has(name: string, value?: string): boolean {
    const key = usv(name);
    const only = value === undefined ? undefined : usv(value);
    return Array.some(this.#pairs, ([n, v]) => n === key && (only === undefined || v === only));
  }

  set(name: string, value: string): void {
    const key = usv(name);
    const found = Array.findFirstIndex(this.#pairs, ([n]) => n === key);
    if (Option.isNone(found)) this.#pairs.push([key, usv(value)]);
    else {
      const index = found.value;
      this.#pairs[index] = [key, usv(value)];
      this.#pairs = Array.filter(this.#pairs, ([n], i) => i <= index || n !== key);
    }
    this.#update();
  }

  /** Sorts by name in code units, stably. */
  sort(): void {
    const indexed = Array.map(this.#pairs, (pair, index) => ({ pair, index }));
    indexed.sort((a, b) => (a.pair[0] < b.pair[0] ? -1 : a.pair[0] > b.pair[0] ? 1 : a.index - b.index));
    this.#pairs = Array.map(indexed, ({ pair }) => pair);
    this.#update();
  }

  forEach(callback: (value: string, name: string, params: URLSearchParams) => void, thisArg?: unknown): void {
    for (let i = 0; i < this.#pairs.length; i++) {
      const [name, value] = this.#pairs[i] ?? ["", ""];
      callback.call(thisArg, value, name, this);
    }
  }

  *entries(): IterableIterator<[string, string]> {
    for (let i = 0; i < this.#pairs.length; i++) {
      const [name, value] = this.#pairs[i] ?? ["", ""];
      yield [name, value];
    }
  }

  *keys(): IterableIterator<string> {
    for (const [name] of this.entries()) yield name;
  }

  *values(): IterableIterator<string> {
    for (const [, value] of this.entries()) yield value;
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }

  toString(): string {
    return serializeForm(this.#pairs);
  }

  get [Symbol.toStringTag](): string {
    return "URLSearchParams";
  }
}

const parseOrThrow = (url: unknown, base?: unknown): UrlRecord => {
  let parsedBase: UrlRecord | null = null;
  if (base !== undefined) {
    parsedBase = parse(usv(base), null) ?? null;
    if (parsedBase === null) throw new TypeError(`Invalid base URL: ${usv(base)}`);
  }
  const record = parse(usv(url), parsedBase);
  if (record === undefined) throw new TypeError(`Invalid URL: ${usv(url)}`);
  return record;
};

class URL {
  readonly #params: URLSearchParams;

  constructor(url: string | URL, base?: string | URL) {
    const record = parseOrThrow(url, base);
    records.set(this, record);
    this.#params = linkParams(this, record.query);
  }

  static parse(url: string | URL, base?: string | URL): URL | null {
    return URL.canParse(url, base) ? new URL(url, base) : null;
  }

  static canParse(url: string | URL, base?: string | URL): boolean {
    let parsedBase: UrlRecord | null = null;
    if (base !== undefined) {
      parsedBase = parse(usv(base), null) ?? null;
      if (parsedBase === null) return false;
    }
    return parse(usv(url), parsedBase) !== undefined;
  }

  get #record(): UrlRecord {
    const record = records.get(this);
    if (record === undefined) throw new TypeError("Illegal invocation");
    return record;
  }

  get href(): string {
    return serialize(this.#record);
  }

  set href(value: string) {
    const record = parse(usv(value), null);
    if (record === undefined) throw new TypeError(`Invalid URL: ${usv(value)}`);
    records.set(this, record);
    replaceParams(this.#params, record.query);
  }

  get origin(): string {
    return origin(this.#record);
  }

  get protocol(): string {
    return `${this.#record.scheme}:`;
  }

  set protocol(value: string) {
    parse(`${usv(value)}:`, null, this.#record, "schemeStart");
  }

  get username(): string {
    return this.#record.username;
  }

  set username(value: string) {
    const record = this.#record;
    if (cannotHaveCredentialsOrPort(record)) return;
    record.username = encodeString(usv(value), userinfoSet);
  }

  get password(): string {
    return this.#record.password;
  }

  set password(value: string) {
    const record = this.#record;
    if (cannotHaveCredentialsOrPort(record)) return;
    record.password = encodeString(usv(value), userinfoSet);
  }

  get host(): string {
    const { host, port } = this.#record;
    if (host === null) return "";
    return port === null ? host : `${host}:${port}`;
  }

  set host(value: string) {
    const record = this.#record;
    if (hasOpaquePath(record)) return;
    this.#change(usv(value), "host");
  }

  get hostname(): string {
    return this.#record.host ?? "";
  }

  set hostname(value: string) {
    const record = this.#record;
    if (hasOpaquePath(record)) return;
    this.#change(usv(value), "hostname");
  }

  get port(): string {
    const { port } = this.#record;
    return port === null ? "" : `${port}`;
  }

  set port(value: string) {
    const record = this.#record;
    if (cannotHaveCredentialsOrPort(record)) return;
    const text = usv(value);
    if (text === "") record.port = null;
    else this.#change(text, "port");
  }

  get pathname(): string {
    return serializePath(this.#record);
  }

  set pathname(value: string) {
    const record = this.#record;
    if (hasOpaquePath(record)) return;
    const path = record.path;
    record.path = [];
    if (parse(usv(value), null, record, "pathStart") === undefined) record.path = path;
  }

  get search(): string {
    const { query } = this.#record;
    return query === null || query === "" ? "" : `?${query}`;
  }

  set search(value: string) {
    const record = this.#record;
    const text = usv(value);
    if (text === "") {
      record.query = null;
      replaceParams(this.#params, null);
      return;
    }
    record.query = "";
    parse(String.startsWith(text, "?") ? String.slice(text, 1) : text, null, record, "query");
    replaceParams(this.#params, record.query);
  }

  get searchParams(): URLSearchParams {
    return this.#params;
  }

  get hash(): string {
    const { fragment } = this.#record;
    return fragment === null || fragment === "" ? "" : `#${fragment}`;
  }

  set hash(value: string) {
    const record = this.#record;
    const text = usv(value);
    if (text === "") {
      record.fragment = null;
      return;
    }
    record.fragment = "";
    parse(String.startsWith(text, "#") ? String.slice(text, 1) : text, null, record, "fragment");
  }

  #change(value: string, state: State) {
    parse(value, null, this.#record, state);
  }

  toString(): string {
    return this.href;
  }

  toJSON(): string {
    return this.href;
  }

  get [Symbol.toStringTag](): string {
    return "URL";
  }
}

export { URL, URLSearchParams };
