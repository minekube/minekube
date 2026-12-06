/**
 * `fetch`, `Headers`, `Request` and `Response` for a bundle, backed by the JDK's `java.net.http.HttpClient`.
 * Each request is sent with `sendAsync`; its completion is a JS function the runtime keeps on the bundle
 * thread (runtime-core's `Callbacks`), so the promise settles there, at the platform's next tick at the latest.
 * Effect's `FetchHttpClient.layer` runs on it as in any Web runtime.
 *
 * As in Node, Deno and Bun, which this follows where a browser has a page: there is no CORS, no cookie jar and
 * no cache; `redirect: "manual"` hands over the redirect response itself; headers the JDK sets itself
 * (`connection`, `content-length`, `expect`, `host`, `upgrade`) are dropped from a request. Redirects are
 * followed here, as the Fetch Standard says, so `url` and `redirected` are right and a 303 becomes a GET.
 * Bodies are whole byte arrays both ways: `body` is null, since there is no `ReadableStream`, and `blob()` is not
 * supported. `FormData` has string entries only (`formData.ts`), sent as multipart/form-data. Plain `http:`
 * speaks HTTP/1.1, `https:` HTTP/2 where the server offers it.
 */
import { Array, Option, Record, String } from "effect";
import { AbortSignal, DOMException, onAbort } from "./abort.ts";
import { type JavaHttpClient, java } from "./java.ts";
import { encodeMultipart, FormData, parseFormData } from "./formData.ts";
import { hex, URL, URLSearchParams } from "./url.ts";
import { codeUnitAt, decode, encode } from "./utf8.ts";

type HeadersInit = Headers | Iterable<readonly [string, string]> | Record.ReadonlyRecord<string, string>;
type BodyInit = string | ArrayBuffer | ArrayBufferView | URLSearchParams | FormData | null;

const token = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const httpWhitespace = /^[\t\n\r ]+|[\t\n\r ]+$/g;

/** `text` quoted for an error message. */
// oxlint-disable-next-line effecttsgo/global-json -- quotes a string for a TypeError's message; JSON.stringify of a string cannot throw.
const quoted = (text: string) => JSON.stringify(text);

/** Web IDL's ByteString conversion: a Symbol, or a character above U+00FF, throws. */
const byteString = (value: unknown): string => {
  if (typeof value === "symbol") throw new TypeError("A Symbol is not a string");
  const text = String.String(value);
  for (let i = 0; i < text.length; i++) if (codeUnitAt(text, i) > 0xff) throw new TypeError(`Not a ByteString: ${quoted(text)}`);
  return text;
};

const headerName = (name: unknown): string => {
  const text = String.String(name);
  if (!token.test(text)) throw new TypeError(`Invalid header name: ${text}`);
  return String.toLowerCase(text);
};

const headerValue = (value: unknown): string => {
  const text = String.replace(String.String(value), httpWhitespace, "");
  // A ByteString without NUL, CR or LF.
  if (/[\0\n\r]|[^\0-ÿ]/.test(text)) throw new TypeError(`Invalid header value: ${quoted(text)}`);
  return text;
};

type Guard = "none" | "response" | "immutable";
let guardHeaders: (headers: Headers, guard: Guard) => void;
let sortedHeaders: (headers: Headers) => [string, string][];

/** Web IDL's pair iterator: live over the headers, `next` on a prototype that inherits `%IteratorPrototype%`. */
const iterators = new WeakMap<object, { readonly headers: Headers; readonly kind: "key" | "value" | "key+value"; index: number }>();
const headersIteratorPrototype = Object.create(Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())) as object, {
  next: {
    value: function next(this: object) {
      const state = iterators.get(this);
      if (state === undefined) throw new TypeError("Illegal invocation");
      const pair = sortedHeaders(state.headers)[state.index];
      if (pair === undefined) return { value: undefined, done: true };
      state.index++;
      return { value: state.kind === "key" ? pair[0] : state.kind === "value" ? pair[1] : pair, done: false };
    },
    enumerable: true,
    writable: true,
    configurable: true,
  },
  [Symbol.toStringTag]: { value: "Headers Iterator", configurable: true },
}) as object;

const iterate = <A>(headers: Headers, kind: "key" | "value" | "key+value"): IterableIterator<A> => {
  const iterator = Object.create(headersIteratorPrototype) as IterableIterator<A>;
  iterators.set(iterator, { headers, kind, index: 0 });
  return iterator;
};

class Headers {
  /** Names lowercased, in the order they were added. */
  #list: [string, string][] = [];
  #guard: Guard = "none";

  constructor(init?: HeadersInit) {
    if (init === undefined) return;
    if (typeof init !== "object" || init === null) throw new TypeError("Headers init must be an object");
    // Web IDL's union of a sequence and a record: the iterator is looked up once, a record read key by key.
    const iterator = (init as Partial<Iterable<unknown>>)[Symbol.iterator];
    if (typeof iterator === "function") {
      for (const pair of { [Symbol.iterator]: () => iterator.call(init) as Iterator<Iterable<unknown>> }) {
        const items = [...pair];
        if (items.length !== 2) throw new TypeError("Each header must be a name and a value");
        this.append(byteString(items[0]), byteString(items[1]));
      }
      return;
    }
    for (const key of Reflect.ownKeys(init)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(init, key);
      if (descriptor === undefined || descriptor.enumerable !== true) continue;
      const name = byteString(key);
      this.append(name, byteString((init as Record.ReadonlyRecord<string | symbol, unknown>)[key]));
    }
  }

  /** Whether a change to `name` happens: immutable headers throw, a response's drop `set-cookie`. */
  #allows(name: string) {
    if (this.#guard === "immutable") throw new TypeError("These headers are immutable");
    return !(this.#guard === "response" && (name === "set-cookie" || name === "set-cookie2"));
  }

  append(name: string, value: string): void {
    const entry: [string, string] = [headerName(name), headerValue(value)];
    if (this.#allows(entry[0])) this.#list.push(entry);
  }

  delete(name: string): void {
    const key = headerName(name);
    if (this.#allows(key)) this.#list = Array.filter(this.#list, ([n]) => n !== key);
  }

  get(name: string): string | null {
    const key = headerName(name);
    const values = Array.map(Array.filter(this.#list, ([n]) => n === key), ([, v]) => v);
    return values.length === 0 ? null : Array.join(values, ", ");
  }

  getSetCookie(): string[] {
    return Array.map(Array.filter(this.#list, ([n]) => n === "set-cookie"), ([, v]) => v);
  }

  has(name: string): boolean {
    const key = headerName(name);
    return Array.some(this.#list, ([n]) => n === key);
  }

  set(name: string, value: string): void {
    const key = headerName(name);
    const text = headerValue(value);
    if (!this.#allows(key)) return;
    const found = Array.findFirstIndex(this.#list, ([n]) => n === key);
    if (Option.isNone(found)) this.#list.push([key, text]);
    else {
      const index = found.value;
      this.#list[index] = [key, text];
      this.#list = Array.filter(this.#list, ([n], i) => i <= index || n !== key);
    }
  }

  forEach(callback: (value: string, name: string, headers: Headers) => void, thisArg?: unknown): void {
    for (let i = 0; ; i++) {
      const pair = sortedHeaders(this)[i];
      if (pair === undefined) return;
      callback.call(thisArg, pair[1], pair[0], this);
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
    return "Headers";
  }

  static {
    guardHeaders = (headers, guard) => {
      headers.#guard = guard;
    };
    // Sorted by name, a name's values combined, but each `set-cookie` on its own.
    sortedHeaders = (headers) => {
      const names = [...new Set(Array.map(headers.#list, ([n]) => n))].sort();
      return Array.flatMap(names, (name): [string, string][] =>
        name === "set-cookie" ? Array.map(headers.getSetCookie(), (value): [string, string] => [name, value]) : [[name, headers.get(name) ?? ""]],
      );
    };
  }
}

/** A body's bytes and the content type it implies. */
const extract = (body: BodyInit | undefined): { readonly bytes: Uint8Array | null; readonly type: string | null } => {
  if (body === undefined || body === null) return { bytes: null, type: null };
  if (typeof body === "string") return { bytes: encode(body), type: "text/plain;charset=UTF-8" };
  if (body instanceof FormData) return encodeMultipart(body);
  if (body instanceof URLSearchParams) return { bytes: encode(body.toString()), type: "application/x-www-form-urlencoded;charset=UTF-8" };
  if (body instanceof ArrayBuffer) return { bytes: new Uint8Array(body.slice(0)), type: null };
  if (ArrayBuffer.isView(body)) return { bytes: new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)), type: null };
  throw new TypeError("This runtime's fetch takes a string, bytes, URLSearchParams or FormData as a body: no streams or Blob");
};

/** The body half of `Request` and `Response`: read once, whole. */
class Body {
  #bytes: Uint8Array | null;
  #used = false;
  /** A fetched body reads only while its request is not aborted. */
  readonly #signal: AbortSignal | null;

  constructor(bytes: Uint8Array | null, signal: AbortSignal | null) {
    this.#bytes = bytes;
    this.#signal = signal;
  }

  get body(): null {
    return null;
  }

  get bodyUsed(): boolean {
    return this.#used;
  }

  /** The bytes, for a copy (`clone`) or to send. */
  protected peek(): Uint8Array | null {
    return this.#bytes;
  }

  #consume(): Promise<Uint8Array> {
    if (this.#used) return Promise.reject(new TypeError("Body has already been read"));
    if (this.#signal?.aborted === true) return Promise.reject(this.#signal.reason);
    this.#used = this.#bytes !== null;
    const bytes = this.#bytes ?? new Uint8Array(0);
    return Promise.resolve(bytes);
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return this.#consume().then((bytes) => bytes.slice().buffer);
  }

  bytes(): Promise<Uint8Array> {
    return this.#consume().then((bytes) => bytes.slice());
  }

  text(): Promise<string> {
    return this.#consume().then((bytes) => decode(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes));
  }

  json(): Promise<unknown> {
    // oxlint-disable-next-line effecttsgo/global-json -- the Fetch Standard's json() parses with JSON.parse and rejects with its SyntaxError.
    return this.text().then((text) => JSON.parse(text) as unknown);
  }

  blob(): Promise<never> {
    return Promise.reject(new TypeError("This runtime has no Blob"));
  }

  /** multipart/form-data or application/x-www-form-urlencoded, by the Content-Type of the request or response. */
  formData(): Promise<FormData> {
    return this.#consume().then((bytes) => parseFormData(bytes, this.contentType()));
  }

  protected contentType(): string | null {
    return null;
  }
}

type RequestRedirect = "follow" | "error" | "manual";

interface RequestInit {
  readonly method?: string;
  readonly headers?: HeadersInit;
  readonly body?: BodyInit;
  readonly signal?: AbortSignal | null;
  readonly redirect?: RequestRedirect;
  readonly [other: string]: unknown;
}

const forbiddenMethods = new Set(["CONNECT", "TRACE", "TRACK"]);
const normalizedMethods = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"]);

class Request extends Body {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly signal: AbortSignal;
  readonly redirect: RequestRedirect;

  constructor(input: string | URL | Request, init: RequestInit = {}) {
    const from = input instanceof Request ? input : null;
    const url = from?.url ?? (typeof input === "string" ? input : (input as URL).href);
    const parsed = URL.parse(url);
    if (parsed === null) throw new TypeError(`Invalid URL: ${url}`);
    if (parsed.username !== "" || parsed.password !== "") throw new TypeError("A request URL must not include credentials");
    let method = init.method ?? from?.method ?? "GET";
    if (!token.test(method)) throw new TypeError(`Invalid method: ${method}`);
    if (forbiddenMethods.has(String.toUpperCase(method))) throw new TypeError(`Forbidden method: ${method}`);
    if (normalizedMethods.has(String.toUpperCase(method))) method = String.toUpperCase(method);
    const { bytes, type } = init.body !== undefined ? extract(init.body) : { bytes: from?.peek() ?? null, type: null };
    if (bytes !== null && (method === "GET" || method === "HEAD")) throw new TypeError(`A ${method} request has no body`);
    if (from?.bodyUsed === true && init.body === undefined) throw new TypeError("The request's body was already read");
    const given = init.signal !== undefined ? init.signal : (from?.signal ?? null);
    super(bytes, null);
    this.url = parsed.href;
    this.method = method;
    this.headers = new Headers(init.headers ?? from?.headers);
    if (type !== null && !this.headers.has("content-type")) this.headers.set("content-type", type);
    this.signal = AbortSignal.any(given === null ? [] : [given]);
    this.redirect = init.redirect ?? from?.redirect ?? "follow";
  }

  protected override contentType(): string | null {
    return this.headers.get("content-type");
  }

  /** The bytes to send. */
  get sent(): Uint8Array | null {
    return this.peek();
  }

  clone(): Request {
    if (this.bodyUsed) throw new TypeError("The request's body was already read");
    return new Request(this);
  }

  get [Symbol.toStringTag](): string {
    return "Request";
  }
}

interface ResponseInit {
  readonly status?: number;
  readonly statusText?: string;
  readonly headers?: HeadersInit;
}

const nullBodyStatuses = new Set([101, 103, 204, 205, 304]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

/** What only this module makes a `Response` from: a fetched one, or `Response.error()`. */
class Internal {
  constructor(
    readonly bytes: Uint8Array | null,
    readonly type: "basic" | "error",
    readonly url: string,
    readonly redirected: boolean,
    readonly signal: AbortSignal | null,
  ) {}
}

class Response extends Body {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly type: "default" | "basic" | "error";
  readonly url: string;
  readonly redirected: boolean;
  readonly #internal: Internal | null;

  constructor(body: BodyInit = null, init: ResponseInit = {}, internal?: unknown) {
    const own = internal instanceof Internal ? internal : null;
    const status = init.status ?? 200;
    const { bytes, type } = own === null ? extract(body) : { bytes: own.bytes, type: null };
    if (own === null && (status < 200 || status > 599)) throw new RangeError(`Invalid status: ${status}`);
    if (own === null && bytes !== null && nullBodyStatuses.has(status)) throw new TypeError(`A ${status} response has no body`);
    super(bytes, own?.signal ?? null);
    this.status = status;
    this.statusText = init.statusText ?? "";
    this.headers = new Headers();
    // A constructed response drops `set-cookie`, as the Fetch Standard says; a fetched one keeps the server's,
    // as server runtimes do, for a client's cookie handling.
    if (own === null) guardHeaders(this.headers, "response");
    for (const [name, value] of new Headers(init.headers)) this.headers.append(name, value);
    if (type !== null && !this.headers.has("content-type")) this.headers.set("content-type", type);
    this.type = own?.type ?? "default";
    this.url = own?.url ?? "";
    this.redirected = own?.redirected ?? false;
    this.#internal = own;
    if (own !== null) guardHeaders(this.headers, "immutable");
  }

  protected override contentType(): string | null {
    return this.headers.get("content-type");
  }

  get ok(): boolean {
    return this.status >= 200 && this.status <= 299;
  }

  clone(): Response {
    if (this.bodyUsed) throw new TypeError("The response's body was already read");
    const init = { status: this.status, statusText: this.statusText, headers: this.headers };
    const own = this.#internal;
    const bytes = this.peek();
    return own === null
      ? new Response(bytes, init)
      : new Response(null, init, new Internal(bytes, own.type, own.url, own.redirected, own.signal));
  }

  static error(): Response {
    return new Response(null, { status: 0 }, new Internal(null, "error", "", false, null));
  }

  static redirect(url: string | URL, status = 302): Response {
    if (!redirectStatuses.has(status)) throw new RangeError(`Invalid redirect status: ${status}`);
    return new Response(null, { status, headers: { location: new URL(String.String(url)).href } });
  }

  static json(data: unknown, init: ResponseInit = {}): Response {
    // oxlint-disable-next-line effecttsgo/global-json -- the Fetch Standard's Response.json() serializes with JSON.stringify and throws its TypeError.
    const response = new Response(JSON.stringify(data), init);
    response.headers.set("content-type", "application/json");
    return response;
  }

  get [Symbol.toStringTag](): string {
    return "Response";
  }
}

// The JDK side.

/** Headers `java.net.http` sets itself and refuses from a caller. */
const restricted = new Set(["connection", "content-length", "expect", "host", "upgrade"]);
const signed = (byte: number) => (byte > 127 ? byte - 256 : byte);

let client: JavaHttpClient | undefined;
/** One client per bundle: it pools connections, and the JVM collects it with the bundle. */
const httpClient = () => {
  if (client !== undefined) return client;
  const Redirect = java().type("java.net.http.HttpClient$Redirect");
  client = java().type("java.net.http.HttpClient").newBuilder().followRedirects(Redirect.NEVER).build();
  return client;
};

/** What `java.net.URI` takes unescaped in a path and query. */
const uriChar = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/?%]$/;

/** A URL as `java.net.URI` takes it: characters the URL Standard leaves in paths and queries escaped. */
const toJavaUri = (url: string) => {
  const parsed = new URL(url);
  // The URL Standard has percent-encoded everything but ASCII here already, so this goes by code unit as by code point.
  const rest = Array.join(
    Array.map(Array.fromIterable(`${parsed.pathname}${parsed.search}`), (char) =>
      uriChar.test(char) ? char : Array.join(Array.map(Array.fromIterable(encode(char)), hex), ""),
    ),
    "",
  );
  return java().type("java.net.URI").create(`${parsed.protocol}//${parsed.host}${rest}`);
};

interface Sent {
  readonly status: number;
  readonly headers: [string, string][];
  readonly bytes: Uint8Array;
}

/** Sends one request, no redirects; `abort` cancels the JDK's exchange. */
const send = (method: string, url: string, headers: Headers, body: Uint8Array | null, done: (result: Sent | Error) => void) => {
  const BodyPublishers = java().type("java.net.http.HttpRequest$BodyPublishers");
  const builder = java().type("java.net.http.HttpRequest").newBuilder(toJavaUri(url));
  if (String.startsWith(url, "http:")) builder.version(java().type("java.net.http.HttpClient$Version").HTTP_1_1);
  for (const [name, value] of headers) if (!restricted.has(name)) builder.header(name, value);
  builder.method(method, body === null ? BodyPublishers.noBody() : BodyPublishers.ofByteArray(java().to(Array.Array.from(body, signed), "byte[]")));
  const exchange = httpClient().sendAsync(builder.build(), java().type("java.net.http.HttpResponse$BodyHandlers").ofByteArray());
  exchange.whenComplete((response, failure) => {
    if (response === null || response === undefined) {
      done(new TypeError(`fetch failed: ${String.String(failure)}`));
      return;
    }
    const received: [string, string][] = [];
    response.headers().map().forEach((name, values) => {
      if (!String.startsWith(name, ":")) values.forEach((value) => received.push([name, value]));
    });
    done({ status: response.statusCode(), headers: received, bytes: Uint8Array.from(response.body()) });
  });
  return () => exchange.cancel(true);
};

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the Fetch Standard's signature, which bundles and Effect's FetchHttpClient call.
const fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
  // oxlint-disable-next-line effecttsgo/new-promise -- fetch returns a Promise, as the Fetch Standard has it; it settles from the JDK's callback.
  new Promise((resolve, reject) => {
    const request = new Request(input, init);
    const { signal } = request;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    if (!/^https?:$/.test(new URL(request.url).protocol)) {
      reject(new TypeError(`fetch supports http: and https:, not ${request.url}`));
      return;
    }
    let cancel = () => {};
    let settled = false;
    const stopListening = onAbort(signal, () => {
      settled = true;
      cancel();
      reject(signal.reason);
    });
    const fail = (error: Error) => {
      settled = true;
      stopListening();
      reject(error);
    };
    let { method } = request;
    const first = new URL(request.url);
    first.hash = "";
    let url = first.href;
    let body = request.sent;
    const headers = new Headers(request.headers);
    let redirects = 0;
    const next = () => {
      try {
        cancel = send(method, url, headers, body, received);
      } catch (error) {
        fail(new TypeError(`fetch failed: ${String.String(error)}`));
      }
    };
    const received = (result: Sent | Error): void => {
        if (settled) return;
        if (result instanceof Error) return fail(result);
        const location = Option.getOrUndefined(Option.map(Array.findFirst(result.headers, ([name]) => name === "location"), ([, value]) => value));
        if (redirectStatuses.has(result.status) && location !== undefined && request.redirect !== "manual") {
          if (request.redirect === "error") return fail(new TypeError(`fetch got a redirect from ${url}, and redirect is "error"`));
          const target = URL.parse(location, url);
          if (target === null || !/^https?:$/.test(target.protocol)) return fail(new TypeError(`fetch got a redirect to an invalid URL: ${location}`));
          if (++redirects > 20) return fail(new TypeError("fetch followed 20 redirects"));
          if (((result.status === 301 || result.status === 302) && method === "POST") || (result.status === 303 && method !== "GET" && method !== "HEAD")) {
            method = "GET";
            body = null;
            for (const name of ["content-encoding", "content-language", "content-location", "content-type"]) headers.delete(name);
          }
          if (new URL(url).origin !== target.origin) headers.delete("authorization");
          target.hash = "";
          url = target.href;
          next();
          return;
        }
        settled = true;
        stopListening();
        const bytes = method === "HEAD" || nullBodyStatuses.has(result.status) ? null : result.bytes;
        resolve(new Response(null, { status: result.status, headers: result.headers }, new Internal(bytes, "basic", url, redirects > 0, signal)));
    };
    next();
  });

for (const [name, value] of Record.toEntries({ fetch, FormData, Headers, Request, Response })) {
  if (!(name in globalThis)) Object.assign(globalThis, { [name]: value });
}

export { DOMException, fetch, FormData, Headers, Request, Response };
