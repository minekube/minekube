/**
 * Web globals for a bundle in a Minekube runtime's JS context, evaluated before any other module.
 * Timers run on the platform's main thread through the host's scheduler (50 ms per tick);
 * `setImmediate` and `queueMicrotask` run before control returns to the platform. `WebSocket` and `fetch`
 * are the JDK's, their events and results on the main thread too. `URL` and `URLSearchParams` follow the
 * URL Standard, `AbortController` and `EventTarget` the DOM Standard.
 */
import { AbortController, AbortSignal, DOMException, Event, EventTarget } from "./abort.ts";
import { currentHost, type Subscription } from "./host.ts";
import { URL, URLSearchParams } from "./url.ts";
import { decode, encode } from "./utf8.ts";
// `WebSocket` and `fetch`, backed by the JDK.
import "./webSocket.ts";
import "./fetch.ts";
import { java } from "./java.ts";

// The JDK's default TLS context, which every HttpClient is built on, `fetch`'s and `WebSocket`'s: the first in a JVM
// parses the trust store, from 100 ms on a fast CPU to a second on a small busy one. Made here, while the bundle
// evaluates on a thread of its own, not at a first request on the bundle thread, where everything else waits for it.
java().type("javax.net.ssl.SSLContext").getDefault();

for (const [name, value] of Object.entries({ AbortController, AbortSignal, DOMException, Event, EventTarget, URL, URLSearchParams })) {
  if (!(name in globalThis)) Object.assign(globalThis, { [name]: value });
}

const host = currentHost();
const timers = new Map<number, Subscription>();
let nextTimer = 1;
const ticks = (millis: number | undefined) => Math.max(0, Math.ceil((millis ?? 0) / 50));

function startTimer(callback: (...args: unknown[]) => void, millis: number | undefined, repeat: boolean, args: unknown[]) {
  const id = nextTimer++;
  const delay = ticks(millis);
  timers.set(id, host.schedule(delay, repeat ? Math.max(1, delay) : 0, () => {
    if (!repeat) timers.delete(id);
    callback(...args);
  }));
  return id;
}

function stopTimer(id: unknown) {
  if (typeof id !== "number") return;
  timers.get(id)?.close();
  timers.delete(id);
}

const microtask = (callback: () => void) => {
  void Promise.resolve().then(callback);
};

Object.assign(globalThis, {
  setTimeout: (callback: (...args: unknown[]) => void, millis?: number, ...args: unknown[]) => startTimer(callback, millis, false, args),
  setInterval: (callback: (...args: unknown[]) => void, millis?: number, ...args: unknown[]) => startTimer(callback, millis, true, args),
  clearTimeout: stopTimer,
  clearInterval: stopTimer,
  setImmediate: (callback: (...args: unknown[]) => void, ...args: unknown[]) => {
    let cancelled = false;
    microtask(() => cancelled || callback(...args));
    return { cancel: () => (cancelled = true) };
  },
  clearImmediate: (handle: { cancel?: () => void } | undefined) => handle?.cancel?.(),
  queueMicrotask: globalThis.queueMicrotask ?? microtask,
});

if (globalThis.performance === undefined) {
  const origin = Date.now();
  Object.assign(globalThis, { performance: { now: () => Date.now() - origin, timeOrigin: origin } });
}

// GraalJS has no Encoding API. Effect UI encodes log frames with it; UTF-8 is all the Web requires.
class Utf8Encoder {
  readonly encoding = "utf-8";
  encode(input = ""): Uint8Array {
    return encode(input);
  }
}

class Utf8Decoder {
  readonly encoding = "utf-8";
  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (input === undefined) return "";
    const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    // The BOM is dropped, as `ignoreBOM: false` does.
    return decode(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes);
  }
}

if (globalThis.TextEncoder === undefined) Object.assign(globalThis, { TextEncoder: Utf8Encoder, TextDecoder: Utf8Decoder });

const print = (...values: unknown[]) => host.log(values.map((value) => typeof value === "string" ? value : String(value)).join(" "));
Object.assign(globalThis, { console: { log: print, info: print, warn: print, error: print, debug: print, trace: print } });
