import { Deferred, Effect, Option, Queue, Result, Schema, Stream } from "effect";
import { Socket } from "effect/socket";

// A page in a browser that speaks the Chrome DevTools Protocol (CDP), such as Kitesurf, for one viewer: its own
// connection and browser context, a screencast of PNG frames, its history, and mouse input. No Java here: on the server the
// runtime's `WebSocket` carries it, in Bun the test's, both through Effect's `Socket`.

export class BrowserError extends Schema.TaggedError<BrowserError, { readonly brand: unique symbol }>()("BrowserError", {
  method: Schema.String,
  message: Schema.String,
}) {}

const Incoming = Schema.Struct({
  id: Schema.optional(Schema.Int),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Unknown),
  sessionId: Schema.optional(Schema.String),
});
const decodeIncoming = Schema.decodeUnknownOption(Schema.fromJsonString(Incoming));

const Outgoing = Schema.Struct({
  id: Schema.Int,
  method: Schema.String,
  params: Schema.Unknown,
  sessionId: Schema.optionalKey(Schema.String),
});
const encodeOutgoing = Schema.encodeEffect(Schema.fromJsonString(Outgoing));

interface Event {
  readonly method: string;
  readonly params: unknown;
  readonly sessionId: string | undefined;
}

/** One CDP connection: commands with their results, and the events, while the Scope is open. */
const connect = Effect.fn("Browser.connect")(function* (endpoint: string) {
  const socket = yield* Socket.makeWebSocket(endpoint, { openTimeout: "5 seconds" });
  const reader = yield* socket.reader.pipe(
    Effect.mapError((error) => BrowserError.make({ method: "connect", message: `${endpoint}: ${error.message}` })),
  );
  const { write } = yield* socket.writer;
  const pending = new Map<number, Deferred.Deferred<unknown, BrowserError>>();
  const events = yield* Queue.unbounded<Event, BrowserError>();
  let lastId = 0;

  const receive = (frame: string | Uint8Array) =>
    Effect.gen(function* () {
      const message = decodeIncoming(typeof frame === "string" ? frame : new TextDecoder().decode(frame));
      if (message._tag === "None") return;
      const { id, result, error, method, params, sessionId } = message.value;
      if (id !== undefined) {
        const waiting = pending.get(id);
        pending.delete(id);
        if (waiting === undefined) return;
        if (error === undefined) yield* Deferred.succeed(waiting, result);
        else yield* Deferred.fail(waiting, BrowserError.make({ method: `#${id}`, message: error.message }));
      } else if (method !== undefined) yield* Queue.offer(events, { method, params, sessionId });
    });
  const lost = (message: string) =>
    Effect.gen(function* () {
      const error = BrowserError.make({ method: "connection", message });
      for (const waiting of pending.values()) yield* Deferred.fail(waiting, error);
      pending.clear();
      yield* Queue.fail(events, error);
    });
  yield* reader.pull.pipe(
    Effect.flatMap((frames) => Effect.forEach(frames, receive, { concurrency: 1, discard: true })),
    Effect.forever,
    Effect.catch((error) => lost(error.message)),
    Effect.forkScoped,
  );

  const write_ = (method: string, params: object, sessionId: string | undefined, id: number) =>
    encodeOutgoing(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }).pipe(
      Effect.flatMap(write),
      Effect.mapError((error) => BrowserError.make({ method, message: error.message })),
    );

  /** Sends a command and waits for its result, decoded with `result`. */
  const send = <A>(result: Schema.Decoder<A>, method: string, params: object = {}, sessionId?: string) =>
    Effect.gen(function* () {
      const id = ++lastId;
      const done = yield* Deferred.make<unknown, BrowserError>();
      pending.set(id, done);
      yield* write_(method, params, sessionId, id);
      const value = yield* Deferred.await(done).pipe(Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(BrowserError.make({ method, message: "no answer within 10 seconds" })),
      }));
      return yield* Schema.decodeUnknownEffect(result)(value).pipe(
        Effect.mapError((error) => BrowserError.make({ method, message: error.message })),
      );
    });

  /** Sends a command without waiting for its result, such as from a finalizer. */
  const notify = (method: string, params: object = {}, sessionId?: string) =>
    write_(method, params, sessionId, ++lastId).pipe(Effect.ignore);

  return { send, notify, events: Stream.fromQueue(events) };
});

const Ignored = Schema.Unknown;
const ContextCreated = Schema.Struct({ browserContextId: Schema.String });
const TargetCreated = Schema.Struct({ targetId: Schema.String });
const Attached = Schema.Struct({ sessionId: Schema.String });
const ScreencastFrame = Schema.Struct({ data: Schema.String, sessionId: Schema.Int });
const decodeFrame = Schema.decodeUnknownResult(ScreencastFrame);
const FrameNavigated = Schema.Struct({ frame: Schema.Struct({ parentId: Schema.optional(Schema.String) }) });
const decodeFrameNavigated = Schema.decodeUnknownOption(FrameNavigated);
const NavigationHistory = Schema.Struct({
  currentIndex: Schema.Int,
  entries: Schema.Array(Schema.Struct({ id: Schema.Int, url: Schema.String, title: Schema.String })),
});

/** What the page sends: a frame it drew, or word that it went somewhere, so its history may have changed. */
export type Update =
  | {
    readonly _tag: "Frame";
    /** A PNG, base64-encoded, a whole image of the page's size. */
    readonly png: string;
    /** Tells the browser the frame was taken, which asks for the next. */
    readonly ack: Effect.Effect<void>;
  }
  | { readonly _tag: "Navigated" };

/** Where the page is, as a browser's toolbar shows it. */
export interface History {
  readonly url: string;
  readonly title: string;
  readonly back: boolean;
  readonly forward: boolean;
}

export interface Page {
  /** The page's frames and navigations. Fails when the connection breaks. */
  readonly updates: Stream.Stream<Update, BrowserError>;
  readonly history: Effect.Effect<History, BrowserError>;
  /** Opens `url` as typing it into the address bar does: the page before stays in the history. */
  readonly navigate: (url: string) => Effect.Effect<void, BrowserError>;
  /** Goes back or forward in the history, or loads the page again; back on the first page does nothing. */
  readonly go: (to: "back" | "forward" | "reload") => Effect.Effect<void, BrowserError>;
  readonly click: (x: number, y: number) => Effect.Effect<void, BrowserError>;
  readonly scroll: (x: number, y: number, deltaY: number) => Effect.Effect<void, BrowserError>;
}

/** Events that may change where the page is or its title. */
const navigated = (method: string, params: unknown) =>
  method === "Page.navigatedWithinDocument" || method === "Page.loadEventFired" ||
  (method === "Page.frameNavigated" && Option.exists(decodeFrameNavigated(params), ({ frame }) => frame.parentId === undefined));

/**
 * Opens `url` in a browser context of its own on the CDP `endpoint`, `width` by `height` pixels, and starts its
 * screencast. Closing the Scope closes the context and the connection.
 */
export const open = Effect.fn("Browser.open")(function* (endpoint: string, url: string, width: number, height: number) {
  const cdp = yield* connect(endpoint);
  const { browserContextId } = yield* cdp.send(ContextCreated, "Target.createBrowserContext");
  yield* Effect.addFinalizer(() => cdp.notify("Target.disposeBrowserContext", { browserContextId }));
  // Kitesurf opens a target on a blank page whatever `url` it is given, and keeps that page in the history.
  const { targetId } = yield* cdp.send(TargetCreated, "Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = yield* cdp.send(Attached, "Target.attachToTarget", { targetId, flatten: true });
  const command = (method: string, params: object = {}) => cdp.send(Ignored, method, params, sessionId).pipe(Effect.asVoid);
  yield* command("Page.enable");
  const all = cdp.send(NavigationHistory, "Page.getNavigationHistory", {}, sessionId);
  // The history from `url` on: the blank page before it is no page to go back to.
  const blank = (yield* all).entries.length;
  const entries = Effect.map(all, ({ currentIndex, entries }) => ({ currentIndex: currentIndex - blank, entries: entries.slice(blank) }));
  yield* command("Page.navigate", { url });
  // The size goes with the screencast: started without it, the stream sets the viewport back to 1280 by 720.
  yield* command("Page.startScreencast", { format: "png", maxWidth: width, maxHeight: height });
  const page: Page = {
    updates: cdp.events.pipe(
      Stream.filter((event) => event.sessionId === sessionId),
      Stream.filterMap(({ method, params }): Result.Result<Update, unknown> => {
        if (method === "Page.screencastFrame") {
          return Result.map(decodeFrame(params), ({ data, sessionId: frame }) => ({
            _tag: "Frame",
            png: data,
            ack: cdp.notify("Page.screencastFrameAck", { sessionId: frame }, sessionId),
          }));
        }
        return navigated(method, params) ? Result.succeed({ _tag: "Navigated" }) : Result.fail(method);
      }),
    ),
    history: Effect.map(entries, ({ currentIndex, entries }) => ({
      url: entries[currentIndex]?.url ?? "",
      title: entries[currentIndex]?.title ?? "",
      back: currentIndex > 0,
      forward: currentIndex < entries.length - 1,
    })),
    navigate: (url) => command("Page.navigate", { url }),
    go: (to) =>
      to === "reload" ? command("Page.reload") : Effect.flatMap(entries, ({ currentIndex, entries }) => {
        const entry = entries[currentIndex + (to === "back" ? -1 : 1)];
        return entry === undefined ? Effect.void : command("Page.navigateToHistoryEntry", { entryId: entry.id });
      }),
    click: (x, y) =>
      Effect.andThen(
        command("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }),
        command("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }),
      ),
    scroll: (x, y, deltaY) => command("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY }),
  };
  return page;
});
