/**
 * The Web `WebSocket` for a bundle, backed by the JDK's `java.net.http.WebSocket`. The runtime calls its
 * listener on the bundle thread (runtime-core's `Callbacks`), so every event reaches JS there, in order,
 * at the platform's next tick at the latest. Text and binary messages, subprotocols and the close handshake
 * work as in a browser; `binaryType` is always `"arraybuffer"`, since there is no `Blob`.
 */
import { Array, String } from "effect";
import { java } from "./java.ts";

// The JDK objects this module calls, as GraalJS gives them.
interface JdkSocket {
  request(count: number): void;
  sendText(data: string, last: boolean): unknown;
  sendBinary(data: unknown, last: boolean): unknown;
  sendClose(code: number, reason: string): unknown;
  abort(): void;
  getSubprotocol(): string;
}
interface ByteBufferValue {
  remaining(): number;
  get(): number;
}
interface Listener {
  onOpen(socket: JdkSocket): void;
  onText(socket: JdkSocket, data: { toString(): string }, last: boolean): null;
  onBinary(socket: JdkSocket, data: ByteBufferValue, last: boolean): null;
  onClose(socket: JdkSocket, code: number, reason: string): null;
  onError(socket: JdkSocket, failure: unknown): void;
}

type EventType = "open" | "message" | "error" | "close";

interface SocketEvent {
  readonly type: EventType;
  readonly target: JdkWebSocket;
  readonly data?: string | ArrayBuffer;
  readonly code?: number;
  readonly reason?: string;
  readonly wasClean?: boolean;
}

type Handler = ((event: SocketEvent) => void) | { handleEvent(event: SocketEvent): void };

/** Messages arrive as fast as the server sends them; Callbacks queues them onto the bundle thread in order. */
const unbounded = Number.MAX_SAFE_INTEGER;

const signed = (byte: number) => (byte > 127 ? byte - 256 : byte);

class JdkWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readyState = 0;
  protocol = "";
  readonly extensions = "";
  readonly bufferedAmount = 0;
  binaryType = "arraybuffer";
  onopen: ((event: SocketEvent) => void) | null = null;
  onmessage: ((event: SocketEvent) => void) | null = null;
  onerror: ((event: SocketEvent) => void) | null = null;
  onclose: ((event: SocketEvent) => void) | null = null;

  #client = java().type("java.net.http.HttpClient").newHttpClient();
  #socket: JdkSocket | undefined;
  #handlers = new Map<EventType, { readonly handler: Handler; readonly once: boolean }[]>();
  #text = "";
  #binary: number[] = [];
  /** A close asked for while connecting: sent once the socket opens. */
  #closeOnOpen: { readonly code: number; readonly reason: string } | undefined;

  constructor(url: string | URL, protocols?: string | ReadonlyArray<string>) {
    this.url = String.String(url);
    const offered = protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : [...protocols];
    let builder = this.#client.newWebSocketBuilder();
    const [first, ...rest] = offered;
    if (first !== undefined) builder = builder.subprotocols(first, ...rest);
    builder.buildAsync(java().type("java.net.URI").create(this.url), this.#listener()).whenComplete((_socket, failure) => {
      if (failure !== null && failure !== undefined) this.#fail();
    });
  }

  #listener(): Listener {
    return {
      onOpen: (socket) => {
        this.#socket = socket;
        socket.request(unbounded);
        if (this.readyState !== JdkWebSocket.CONNECTING) return socket.abort();
        if (this.#closeOnOpen !== undefined) {
          this.readyState = JdkWebSocket.CLOSING;
          socket.sendClose(this.#closeOnOpen.code, this.#closeOnOpen.reason);
          return;
        }
        this.protocol = socket.getSubprotocol();
        this.readyState = JdkWebSocket.OPEN;
        this.#dispatch({ type: "open", target: this });
      },
      onText: (_socket, data, last) => {
        this.#text += data.toString();
        if (last) {
          const text = this.#text;
          this.#text = "";
          if (this.readyState === JdkWebSocket.OPEN) this.#dispatch({ type: "message", target: this, data: text });
        }
        return null;
      },
      onBinary: (_socket, data, last) => {
        for (let left = data.remaining(); left > 0; left--) this.#binary.push(data.get() & 0xff);
        if (last) {
          const bytes = Uint8Array.from(this.#binary);
          this.#binary = [];
          if (this.readyState === JdkWebSocket.OPEN) this.#dispatch({ type: "message", target: this, data: bytes.buffer });
        }
        return null;
      },
      onClose: (_socket, code, reason) => {
        this.#closed(code, reason, true);
        return null;
      },
      onError: () => this.#fail(),
    };
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState === JdkWebSocket.CONNECTING) throw new Error("InvalidStateError: the WebSocket is still connecting");
    const socket = this.#socket;
    if (this.readyState !== JdkWebSocket.OPEN || socket === undefined) return;
    if (typeof data === "string") {
      socket.sendText(data, true);
      return;
    }
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    socket.sendBinary(java().type("java.nio.ByteBuffer").wrap(java().to(Array.Array.from(bytes, signed), "byte[]")), true);
  }

  close(code?: number, reason?: string): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new Error(`InvalidAccessError: ${code} is neither 1000 nor in 3000 to 4999`);
    }
    if (this.readyState === JdkWebSocket.CLOSING || this.readyState === JdkWebSocket.CLOSED) return;
    const close = { code: code ?? 1000, reason: reason ?? "" };
    const socket = this.#socket;
    if (socket === undefined) {
      this.#closeOnOpen = close;
      this.readyState = JdkWebSocket.CLOSING;
      return;
    }
    this.readyState = JdkWebSocket.CLOSING;
    socket.sendClose(close.code, close.reason);
  }

  addEventListener(type: EventType, handler: Handler | null, options?: boolean | { readonly once?: boolean }): void {
    if (handler === null) return;
    const handlers = this.#handlers.get(type) ?? [];
    if (Array.some(handlers, (entry) => entry.handler === handler)) return;
    handlers.push({ handler, once: typeof options === "object" && options.once === true });
    this.#handlers.set(type, handlers);
  }

  removeEventListener(type: EventType, handler: Handler | null): void {
    const handlers = this.#handlers.get(type);
    if (handlers === undefined) return;
    this.#handlers.set(type, Array.filter(handlers, (entry) => entry.handler !== handler));
  }

  dispatchEvent(event: SocketEvent): boolean {
    this.#dispatch(event);
    return true;
  }

  #dispatch(event: SocketEvent): void {
    const property = { open: this.onopen, message: this.onmessage, error: this.onerror, close: this.onclose }[event.type];
    if (property !== null) property.call(this, event);
    // A copy: a handler may remove itself or others.
    for (const entry of (this.#handlers.get(event.type) ?? []).slice()) {
      if (entry.once) this.removeEventListener(event.type, entry.handler);
      if (typeof entry.handler === "function") entry.handler.call(this, event);
      else entry.handler.handleEvent(event);
    }
  }

  /** The connection failed or broke: `error`, then `close` with 1006, as a browser reports it. */
  #fail(): void {
    if (this.readyState === JdkWebSocket.CLOSED) return;
    this.#socket?.abort();
    this.readyState = JdkWebSocket.CLOSED;
    this.#dispatch({ type: "error", target: this });
    this.#closed(1006, "", false);
  }

  #closed(code: number, reason: string, wasClean: boolean): void {
    const already = this.readyState === JdkWebSocket.CLOSED && wasClean;
    this.readyState = JdkWebSocket.CLOSED;
    // After the JDK has answered a close from the server, which it does once this listener call returns.
    // oxlint-disable-next-line effecttsgo/global-timers -- WebSocket is a Web API with no Effect runtime; the prelude's setTimeout runs on the host's scheduler.
    setTimeout(() => this.#client.shutdownNow(), 1000);
    if (!already) this.#dispatch({ type: "close", target: this, code, reason, wasClean });
  }
}

if (globalThis.WebSocket === undefined) Object.assign(globalThis, { WebSocket: JdkWebSocket });
