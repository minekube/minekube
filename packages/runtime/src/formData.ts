/**
 * `FormData` as the XMLHttpRequest Standard defines it, with string entries only: the runtime has no `Blob` or
 * `File`, so a value is always a string, as Web IDL converts anything that is no Blob. With it, `multipart/form-data`
 * as HTML encodes it for `fetch` bodies, and the parsing `formData()` does on a body, multipart and
 * `application/x-www-form-urlencoded` alike.
 */
import { Array, Option, pipe, String } from "effect";
import { dual } from "effect/Function";
import { parseUrlencoded } from "./url.ts";
import { codeUnitAt, decode, encode, toUSVString } from "./utf8.ts";

const usv = (value: unknown) => toUSVString(String.String(value));

type Kind = "key" | "value" | "key+value";

let entriesOf: (formData: FormData) => ReadonlyArray<readonly [string, string]>;

/** Web IDL's pair iterator: live over the entry list, `next` on a prototype that inherits `%IteratorPrototype%`. */
const iterators = new WeakMap<object, { readonly formData: FormData; readonly kind: Kind; index: number }>();
const iteratorPrototype = Object.create(Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())) as object, {
  next: {
    value: function next(this: object) {
      const state = iterators.get(this);
      if (state === undefined) throw new TypeError("Illegal invocation");
      const entry = entriesOf(state.formData)[state.index];
      if (entry === undefined) return { value: undefined, done: true };
      state.index++;
      return { value: state.kind === "key" ? entry[0] : state.kind === "value" ? entry[1] : [entry[0], entry[1]], done: false };
    },
    enumerable: true,
    writable: true,
    configurable: true,
  },
  [Symbol.toStringTag]: { value: "FormData Iterator", configurable: true },
}) as object;

const iterate = <A>(formData: FormData, kind: Kind): IterableIterator<A> => {
  const iterator = Object.create(iteratorPrototype) as IterableIterator<A>;
  iterators.set(iterator, { formData, kind, index: 0 });
  return iterator;
};

class FormData {
  #entries: [string, string][] = [];

  constructor(...form: ReadonlyArray<unknown>) {
    // A form element is what the standard takes here, and there are none in this runtime.
    if (form.length > 0 && form[0] !== undefined) throw new TypeError("FormData takes no form in this runtime");
  }

  append(name: string, value: string, ...filename: ReadonlyArray<string>): void {
    if (filename.length > 0) throw new TypeError("A filename needs a Blob, which this runtime has not");
    this.#entries.push([usv(name), usv(value)]);
  }

  delete(name: string): void {
    const key = usv(name);
    this.#entries = Array.filter(this.#entries, ([n]) => n !== key);
  }

  get(name: string): string | null {
    const key = usv(name);
    return Option.getOrNull(Option.map(Array.findFirst(this.#entries, ([n]) => n === key), ([, v]) => v));
  }

  getAll(name: string): string[] {
    const key = usv(name);
    return Array.map(Array.filter(this.#entries, ([n]) => n === key), ([, v]) => v);
  }

  has(name: string): boolean {
    const key = usv(name);
    return Array.some(this.#entries, ([n]) => n === key);
  }

  set(name: string, value: string, ...filename: ReadonlyArray<string>): void {
    if (filename.length > 0) throw new TypeError("A filename needs a Blob, which this runtime has not");
    const key = usv(name);
    const text = usv(value);
    const found = Array.findFirstIndex(this.#entries, ([n]) => n === key);
    if (Option.isNone(found)) this.#entries.push([key, text]);
    else {
      const index = found.value;
      this.#entries[index] = [key, text];
      this.#entries = Array.filter(this.#entries, ([n], i) => i <= index || n !== key);
    }
  }

  forEach(callback: (value: string, name: string, formData: FormData) => void, thisArg?: unknown): void {
    for (let i = 0; ; i++) {
      const entry = this.#entries[i];
      if (entry === undefined) return;
      callback.call(thisArg, entry[1], entry[0], this);
    }
  }

  entries(): IterableIterator<[string, string]> {
    return iterate(this, "key+value");
  }

  keys(): IterableIterator<string> {
    return iterate(this, "key");
  }

  values(): IterableIterator<string> {
    return iterate(this, "value");
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries();
  }

  get [Symbol.toStringTag](): string {
    return "FormData";
  }

  static {
    entriesOf = (formData) => formData.#entries;
  }
}

/** Every lone CR or LF as CRLF, as the multipart encoding normalizes names and values. */
const crlf = (text: string) => String.replace(text, /\r(?!\n)|(?<!\r)\n/g, "\r\n");
const escapeName = (name: string) =>
  pipe(crlf(name), String.replaceAll("\n", "%0A"), String.replaceAll("\r", "%0D"), String.replaceAll('"', "%22"));

/** A boundary character: random, as HTML's multipart encoding asks, from a web API that runs outside any Effect. */
// oxlint-disable-next-line effecttsgo/global-random -- FormData's encoding is synchronous Web API code with no Effect runtime to ask for Random.
const boundaryChar = () => Math.floor(Math.random() * 36).toString(36);

/** HTML's multipart/form-data encoding of `formData`, with a fresh boundary. */
export const encodeMultipart = (formData: FormData): { readonly bytes: Uint8Array; readonly type: string } => {
  const boundary = `----MinekubeFormBoundary${Array.join(Array.makeBy(16, boundaryChar), "")}`;
  let body = "";
  for (const [name, value] of entriesOf(formData)) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${escapeName(name)}"\r\n\r\n${crlf(value)}\r\n`;
  }
  body += `--${boundary}--\r\n`;
  return { bytes: encode(body), type: `multipart/form-data; boundary=${boundary}` };
};

/** A MIME type's essence, lowercased, and its parameters, names lowercased and quotes removed. */
const parseMimeType = (type: string) => {
  const [essence, ...rest] = String.split(type, ";");
  const parameters = new Map<string, string>();
  for (const parameter of rest) {
    const equals = String.indexOf(parameter, "=");
    if (Option.isNone(equals)) continue;
    const name = pipe(parameter, String.slice(0, equals.value), String.trim, String.toLowerCase);
    let value = String.trim(String.slice(parameter, equals.value + 1));
    if (String.startsWith(value, '"')) {
      const quoted = String.slice(value, 1);
      const close = String.indexOf(quoted, '"');
      value = String.replace(Option.isSome(close) ? String.slice(quoted, 0, close.value) : quoted, /\\(.)/g, "$1");
    }
    if (!parameters.has(name)) parameters.set(name, value);
  }
  return { essence: String.toLowerCase(String.trim(essence)), parameters };
};

const indexOf = (bytes: Uint8Array, needle: Uint8Array, from: number) => {
  outer: for (let i = from; i <= bytes.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
};

const latin1 = (bytes: Uint8Array) => Array.join(Array.map(Array.fromIterable(bytes), (byte) => String.String.fromCharCode(byte)), "");

/** The multipart/form-data parser: each part's name and its value as UTF-8; a file part throws, as there is no File. */
const parseMultipart = (bytes: Uint8Array, boundary: string): FormData => {
  const formData = new FormData();
  const delimiter = encode(`--${boundary}`);
  let at = indexOf(bytes, delimiter, 0);
  if (at !== 0) throw new TypeError("The multipart body does not start with its boundary");
  for (;;) {
    at += delimiter.length;
    if (bytes[at] === 0x2d && bytes[at + 1] === 0x2d) return formData;
    if (bytes[at] !== 0x0d || bytes[at + 1] !== 0x0a) throw new TypeError("A multipart boundary is not followed by CRLF");
    at += 2;
    const headersEnd = indexOf(bytes, encode("\r\n\r\n"), at);
    if (headersEnd === -1) throw new TypeError("A multipart part has no end of its headers");
    let name: string | undefined;
    for (const line of String.split(latin1(bytes.subarray(at, headersEnd)), "\r\n")) {
      const colon = Option.getOrElse(String.indexOf(line, ":"), () => -1);
      if (pipe(line, String.slice(0, colon), String.trim, String.toLowerCase) !== "content-disposition") continue;
      const { essence, parameters } = parseMimeType(String.slice(line, colon + 1));
      if (essence !== "form-data") throw new TypeError("A multipart part is not form-data");
      if (parameters.has("filename")) throw new TypeError("A multipart part is a file, and this runtime has no File");
      name = parameters.get("name");
    }
    if (name === undefined) throw new TypeError("A multipart part has no name");
    const next = indexOf(bytes, encode(`\r\n--${boundary}`), headersEnd + 4);
    if (next === -1) throw new TypeError("A multipart part has no closing boundary");
    const decodedName = pipe(
      decode(Uint8Array.from(name, (char) => codeUnitAt(char, 0))),
      String.replaceAll("%0A", "\n"),
      String.replaceAll("%0D", "\r"),
      String.replaceAll("%22", '"'),
    );
    formData.append(decodedName, decode(bytes.subarray(headersEnd + 4, next)));
    at = next + 2;
  }
};

/** What `formData()` makes of a body with the given Content-Type. */
export const parseFormData: {
  (contentType: string | null): (bytes: Uint8Array) => FormData;
  (bytes: Uint8Array, contentType: string | null): FormData;
} = dual(2, (bytes: Uint8Array, contentType: string | null): FormData => {
  const { essence, parameters } = parseMimeType(contentType ?? "");
  if (essence === "multipart/form-data") {
    const boundary = parameters.get("boundary");
    if (boundary === undefined || boundary === "") throw new TypeError("A multipart/form-data body needs a boundary");
    return parseMultipart(bytes, boundary);
  }
  if (essence === "application/x-www-form-urlencoded") {
    const formData = new FormData();
    for (const [name, value] of parseUrlencoded(bytes)) formData.append(name, value);
    return formData;
  }
  throw new TypeError(`formData() reads multipart/form-data or application/x-www-form-urlencoded, not ${contentType ?? "no type"}`);
});

export { FormData };
