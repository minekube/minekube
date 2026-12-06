/**
 * `Event`, `EventTarget`, `DOMException`, `AbortController` and `AbortSignal` as the DOM Standard defines them,
 * as far as a page-less runtime has them: no event paths or capture, since there is no tree. `fetch` aborts
 * through these, and so does Effect (`Effect.tryPromise` with a signal, `HttpClient`).
 */
import { Array, Option, Record, String } from "effect";
import { dual } from "effect/Function";

const legacyCodes: Record.ReadonlyRecord<string, number> = {
  IndexSizeError: 1,
  HierarchyRequestError: 3,
  WrongDocumentError: 4,
  InvalidCharacterError: 5,
  NoModificationAllowedError: 7,
  NotFoundError: 8,
  NotSupportedError: 9,
  InvalidStateError: 11,
  SyntaxError: 12,
  InvalidModificationError: 13,
  NamespaceError: 14,
  InvalidAccessError: 15,
  TypeMismatchError: 17,
  SecurityError: 18,
  NetworkError: 19,
  AbortError: 20,
  URLMismatchError: 21,
  QuotaExceededError: 22,
  TimeoutError: 23,
  InvalidNodeTypeError: 24,
  DataCloneError: 25,
};

// oxlint-disable-next-line effecttsgo/extends-native-error -- Web IDL makes DOMException an Error: `instanceof Error`, `stack`, and what code that catches it expects.
class DOMException extends Error {
  readonly #name: string;

  constructor(message = "", name = "Error") {
    super(message);
    this.#name = name;
  }

  override get name(): string {
    return this.#name;
  }

  get code(): number {
    return legacyCodes[this.#name] ?? 0;
  }
}

// Set by the classes' static blocks: what this module does with their private state.
let dispatching: (event: Event, target: EventTarget, run: (stopped: () => boolean) => void) => boolean;
let trusted: (event: Event) => Event;
let abortSignal: (signal: AbortSignal, reason: unknown) => void;
let newSignal: () => AbortSignal;
const constructing = Symbol("AbortSignal");

/**
 * Runs `algorithm` when `signal` aborts, before its `abort` event and before listeners added later; returns
 * what stops that. For `fetch`, which must reject before user code hears of the abort.
 */
export const onAbort: {
  (algorithm: () => void): (signal: AbortSignal) => () => void;
  (signal: AbortSignal, algorithm: () => void): () => void;
} = dual(2, (signal: AbortSignal, algorithm: () => void) => addAlgorithm(signal, algorithm));
let addAlgorithm: (signal: AbortSignal, algorithm: () => void) => () => void;

interface EventInit {
  readonly bubbles?: boolean;
  readonly cancelable?: boolean;
  readonly composed?: boolean;
}

class Event {
  static readonly NONE = 0;
  static readonly CAPTURING_PHASE = 1;
  static readonly AT_TARGET = 2;
  static readonly BUBBLING_PHASE = 3;

  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly composed: boolean;
  readonly timeStamp = performance.now();
  #trusted = false;
  #target: EventTarget | null = null;
  #currentTarget: EventTarget | null = null;
  #canceled = false;
  #stopped = false;
  #dispatching = false;

  constructor(type: string, init: EventInit = {}) {
    this.type = String.String(type);
    this.bubbles = init.bubbles === true;
    this.cancelable = init.cancelable === true;
    this.composed = init.composed === true;
  }

  /** Whether the runtime fired this event, rather than a `dispatchEvent` of the bundle. */
  get isTrusted(): boolean {
    return this.#trusted;
  }

  get target(): EventTarget | null {
    return this.#target;
  }

  get srcElement(): EventTarget | null {
    return this.#target;
  }

  get currentTarget(): EventTarget | null {
    return this.#currentTarget;
  }

  get eventPhase(): number {
    return this.#dispatching ? Event.AT_TARGET : Event.NONE;
  }

  get defaultPrevented(): boolean {
    return this.#canceled;
  }

  preventDefault(): void {
    if (this.cancelable) this.#canceled = true;
  }

  stopPropagation(): void {}

  stopImmediatePropagation(): void {
    this.#stopped = true;
  }

  composedPath(): EventTarget[] {
    return this.#dispatching && this.#currentTarget !== null ? [this.#currentTarget] : [];
  }

  static {
    trusted = (event) => {
      event.#trusted = true;
      return event;
    };
    dispatching = (event, target, run) => {
      if (event.#dispatching) throw new DOMException("The event is already being dispatched", "InvalidStateError");
      event.#dispatching = true;
      event.#target = target;
      event.#currentTarget = target;
      run(() => event.#stopped);
      event.#dispatching = false;
      event.#currentTarget = null;
      event.#stopped = false;
      return !event.#canceled;
    };
  }
}

type Listener = ((event: Event) => void) | { handleEvent(event: Event): void };

interface Registration {
  readonly listener: Listener;
  readonly once: boolean;
  removed: boolean;
}

interface ListenerOptions {
  readonly once?: boolean;
  readonly capture?: boolean;
  readonly passive?: boolean;
  readonly signal?: AbortSignal;
}

/** An error a listener threw: reported, as a browser reports it, without stopping the other listeners. */
// oxlint-disable-next-line effecttsgo/global-console -- the DOM reports the exception to the console, which the prelude routes to the host's log; no Effect runs here.
const report = (error: unknown) => console.error(error instanceof Error ? (error.stack ?? String.String(error)) : String.String(error));

class EventTarget {
  readonly #listeners = new Map<string, Registration[]>();

  addEventListener(type: string, listener: Listener | null, options: boolean | ListenerOptions = {}): void {
    if (listener === null || listener === undefined) return;
    const { once = false, signal } = typeof options === "boolean" ? {} : options;
    if (signal?.aborted === true) return;
    const registrations = this.#listeners.get(type) ?? [];
    if (Array.some(registrations, (registration) => registration.listener === listener)) return;
    registrations.push({ listener, once, removed: false });
    this.#listeners.set(type, registrations);
    signal?.addEventListener("abort", () => this.removeEventListener(type, listener));
  }

  removeEventListener(type: string, listener: Listener | null): void {
    const registrations = this.#listeners.get(type);
    if (registrations === undefined) return;
    const index = Array.findFirstIndex(registrations, (registration) => registration.listener === listener);
    if (Option.isNone(index)) return;
    const [removed] = registrations.splice(index.value, 1);
    if (removed !== undefined) removed.removed = true;
  }

  dispatchEvent(event: Event): boolean {
    return dispatching(event, this, (stopped) => {
      // A copy: listeners added while dispatching wait for the next event, removed ones are skipped.
      for (const registration of (this.#listeners.get(event.type) ?? []).slice()) {
        if (registration.removed) continue;
        if (registration.once) this.removeEventListener(event.type, registration.listener);
        try {
          if (typeof registration.listener === "function") registration.listener.call(this, event);
          else registration.listener.handleEvent(event);
        } catch (error) {
          report(error);
        }
        if (stopped()) break;
      }
    });
  }
}

class AbortSignal extends EventTarget {
  #aborted = false;
  #reason: unknown = undefined;
  #onabort: ((event: Event) => void) | null = null;
  #handler: ((event: Event) => void) | null = null;
  /** What `fetch` and others run on abort, before the `abort` event. */
  readonly #algorithms = new Set<() => void>();
  /** For a signal from `AbortSignal.any`: the signals it follows; for those, the signals that follow them. */
  readonly #sources = new Set<AbortSignal>();
  readonly #dependents = new Set<AbortSignal>();

  constructor(key?: symbol) {
    super();
    if (key !== constructing) throw new TypeError("Illegal constructor: use AbortController or AbortSignal.abort()");
  }

  get aborted(): boolean {
    return this.#aborted;
  }

  get reason(): unknown {
    return this.#reason;
  }

  get onabort(): ((event: Event) => void) | null {
    return this.#onabort;
  }

  set onabort(handler: ((event: Event) => void) | null) {
    this.#onabort = typeof handler === "function" ? handler : null;
    // An event handler keeps the place it was first set at among the listeners.
    if (this.#handler === null && this.#onabort !== null) {
      this.#handler = (event) => this.#onabort?.call(this, event);
      this.addEventListener("abort", this.#handler);
    }
  }

  throwIfAborted(): void {
    if (this.#aborted) throw this.#reason;
  }

  static abort(reason?: unknown): AbortSignal {
    const signal = new AbortSignal(constructing);
    signal.#aborted = true;
    signal.#reason = reason === undefined ? new DOMException("This operation was aborted", "AbortError") : reason;
    return signal;
  }

  static timeout(milliseconds: number): AbortSignal {
    const signal = new AbortSignal(constructing);
    // oxlint-disable-next-line effecttsgo/global-timers -- the DOM's timeout() is a platform timer; the prelude's setTimeout runs it on the host's scheduler.
    setTimeout(() => signal.#abort(new DOMException("The operation timed out", "TimeoutError")), milliseconds);
    return signal;
  }

  static any(signals: Iterable<AbortSignal>): AbortSignal {
    const signal = new AbortSignal(constructing);
    const given = [...signals];
    const aborted = Array.findFirst(given, (source) => source.aborted);
    if (Option.isSome(aborted)) {
      signal.#aborted = true;
      signal.#reason = aborted.value.reason;
      return signal;
    }
    // A dependent signal follows the sources of the signals it was given, never other dependents.
    for (const source of Array.flatMap(given, (one) => (one.#sources.size === 0 ? [one] : [...one.#sources]))) {
      signal.#sources.add(source);
      source.#dependents.add(signal);
    }
    return signal;
  }

  /** Signal abort: this signal and its dependents take the reason, then each runs its algorithms and fires `abort`. */
  #abort(reason: unknown): void {
    if (this.#aborted) return;
    this.#aborted = true;
    this.#reason = reason === undefined ? new DOMException("This operation was aborted", "AbortError") : reason;
    const dependents = Array.filter(this.#dependents, (dependent) => !dependent.#aborted);
    for (const dependent of dependents) {
      dependent.#aborted = true;
      dependent.#reason = this.#reason;
    }
    this.#steps();
    for (const dependent of dependents) dependent.#steps();
  }

  #steps(): void {
    const algorithms = [...this.#algorithms];
    this.#algorithms.clear();
    for (const algorithm of algorithms) algorithm();
    this.dispatchEvent(trusted(new Event("abort")));
  }

  static {
    abortSignal = (signal, reason) => signal.#abort(reason);
    newSignal = () => new AbortSignal(constructing);
    addAlgorithm = (signal, algorithm) => {
      signal.#algorithms.add(algorithm);
      return () => signal.#algorithms.delete(algorithm);
    };
  }
}

class AbortController {
  readonly #signal = newSignal();

  get signal(): AbortSignal {
    return this.#signal;
  }

  abort(reason?: unknown): void {
    abortSignal(this.#signal, reason);
  }
}

export { AbortController, AbortSignal, DOMException, Event, EventTarget };
