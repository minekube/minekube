/**
 * Web globals for a bundle in a Minekube runtime's JS context, evaluated before any other module.
 * Timers run on the platform's main thread through the host's scheduler (50 ms per tick);
 * `setImmediate` and `queueMicrotask` run before control returns to the platform. `WebSocket` is the
 * JDK's, its events on the main thread too.
 */
import { currentHost, type Subscription } from "./host.ts";
// `WebSocket`, backed by the JDK.
import "./webSocket.ts";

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
    const bytes: Array<number> = [];
    for (const char of input) {
      let code = char.codePointAt(0) ?? 0xfffd;
      if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
    return Uint8Array.from(bytes);
  }
}

class Utf8Decoder {
  readonly encoding = "utf-8";
  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (input === undefined) return "";
    const bytes = input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    let out = "";
    let i = 0;
    while (i < bytes.length) {
      const first = bytes[i++];
      if (first < 0x80) {
        out += String.fromCharCode(first);
        continue;
      }
      const extra = first >= 0xf8 ? -1 : first >= 0xf0 ? 3 : first >= 0xe0 ? 2 : first >= 0xc0 ? 1 : -1;
      let code = first & (0x3f >> extra);
      let valid = extra > 0 && i + extra <= bytes.length;
      for (let k = 0; valid && k < extra; k++) {
        const next = bytes[i + k];
        valid = (next & 0xc0) === 0x80;
        code = (code << 6) | (next & 0x3f);
      }
      if (!valid || code > 0x10ffff) {
        out += "�";
        continue;
      }
      i += extra;
      out += String.fromCodePoint(code);
    }
    return out;
  }
}

if (globalThis.TextEncoder === undefined) Object.assign(globalThis, { TextEncoder: Utf8Encoder, TextDecoder: Utf8Decoder });

const print = (...values: unknown[]) => host.log(values.map((value) => typeof value === "string" ? value : String(value)).join(" "));
Object.assign(globalThis, { console: { log: print, info: print, warn: print, error: print, debug: print, trace: print } });
