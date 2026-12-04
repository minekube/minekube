/**
 * Web timer globals for a game bundle running inside the server's JS context, evaluated before
 * any other module. Timers run on the server thread through the runtime's scheduler (50 ms per
 * tick); `setImmediate` and `queueMicrotask` run before control returns to the server.
 */
import { currentHost, type Subscription } from "./host.ts";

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

const print = (...values: unknown[]) => host.log(values.map((value) => typeof value === "string" ? value : String(value)).join(" "));
Object.assign(globalThis, { console: { log: print, info: print, warn: print, error: print, debug: print, trace: print } });
