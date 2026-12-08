/**
 * GraalJS's `Java` global, as far as this platform-free package uses it. Each platform package types all
 * of it against its generated classes; a bundle runs on one of the runtimes, where the global exists.
 */

/** A Java class or interface: `instanceof` asks the JVM. */
export interface HostClass {
  [Symbol.hasInstance](value: unknown): boolean;
}

/** `java.lang.Enum`: every constant has its `name()`. */
interface EnumClass {
  [Symbol.hasInstance](value: unknown): value is { name(): string };
}

/** A class with the static factories the value conversions call. */
interface ValueClass extends HostClass {
  fromString(value: string): unknown;
  valueOf(value: string): unknown;
}

/** `java.lang.AutoCloseable`. */
interface AutoCloseableClass {
  [Symbol.hasInstance](value: unknown): value is { close(): void };
}

/** The JDK classes behind the prelude's `WebSocket` and `fetch`; `java.net.http` is in no generated package. */
interface HttpClientClass {
  newHttpClient(): {
    newWebSocketBuilder(): WebSocketBuilder;
    shutdownNow(): void;
  };
  newBuilder(): { followRedirects(policy: unknown): { build(): JavaHttpClient } };
}
/** A `java.util.Map` or `List` as GraalJS gives it, iterated with a JS function. */
interface JavaMap<K, V> {
  forEach(action: (key: K, value: V) => void): void;
}
interface JavaList<T> {
  forEach(action: (value: T) => void): void;
}
export interface JavaHttpResponse {
  statusCode(): number;
  headers(): { map(): JavaMap<string, JavaList<string>> };
  /** A `byte[]`: signed bytes. */
  body(): ArrayLike<number>;
}
export interface JavaHttpClient {
  sendAsync(
    request: unknown,
    handler: unknown,
  ): {
    whenComplete(action: (response: JavaHttpResponse | null, failure: unknown) => void): unknown;
    cancel(mayInterruptIfRunning: boolean): boolean;
  };
}
interface HttpRequestBuilder {
  version(version: unknown): HttpRequestBuilder;
  header(name: string, value: string): HttpRequestBuilder;
  method(method: string, body: unknown): HttpRequestBuilder;
  build(): unknown;
}
export interface WebSocketBuilder {
  subprotocols(first: string, ...rest: ReadonlyArray<string>): WebSocketBuilder;
  buildAsync(uri: unknown, listener: object): { whenComplete(callback: (socket: unknown, failure: unknown) => void): unknown };
}

declare const Java: {
  type(className: "java.net.http.HttpClient"): HttpClientClass;
  type(className: "java.net.http.HttpClient$Redirect"): { readonly NEVER: unknown };
  type(className: "java.net.http.HttpClient$Version"): { readonly HTTP_1_1: unknown };
  type(className: "java.net.http.HttpRequest"): { newBuilder(uri: unknown): HttpRequestBuilder };
  type(className: "java.net.http.HttpRequest$BodyPublishers"): { noBody(): unknown; ofByteArray(bytes: unknown): unknown };
  type(className: "java.net.http.HttpResponse$BodyHandlers"): { ofByteArray(): unknown };
  type(className: "java.net.URI"): { create(uri: string): unknown };
  type(className: "javax.net.ssl.SSLContext"): { getDefault(): unknown };
  type(className: "java.nio.ByteBuffer"): { wrap(bytes: unknown): unknown };
  to(values: ReadonlyArray<number>, className: "byte[]"): unknown;
  type(className: "java.lang.Enum"): EnumClass;
  type(className: "java.lang.AutoCloseable"): AutoCloseableClass;
  type(className: "net.kyori.adventure.key.Key"): { key(value: string): unknown };
  type(className: string): ValueClass;
};

/** The `Java` global; only call it on a runtime. */
export const java = () => Java;
