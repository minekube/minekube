import { Deferred, Effect, Queue, Schema, Stream } from "effect";
import { Socket } from "effect/socket";

// A page in a browser that speaks the Chrome DevTools Protocol (CDP), such as Kitesurf, for one viewer: its own
// connection and browser context, a screencast of PNG frames, and mouse input. No Java here: on the server the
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

/** A frame of the page: a PNG, base64-encoded, and how to tell the browser it was taken, which asks for the next. */
export interface Frame {
  readonly png: string;
  readonly ack: Effect.Effect<void>;
}

export interface Page {
  /** Every frame the page draws, each a whole image of `width` by `height`. Fails when the connection breaks. */
  readonly frames: Stream.Stream<Frame, BrowserError>;
  readonly click: (x: number, y: number) => Effect.Effect<void, BrowserError>;
  readonly scroll: (x: number, y: number, deltaY: number) => Effect.Effect<void, BrowserError>;
}

/**
 * Opens `url` in a browser context of its own on the CDP `endpoint`, `width` by `height` pixels, and starts its
 * screencast. Closing the Scope closes the context and the connection.
 */
export const open = Effect.fn("Browser.open")(function* (endpoint: string, url: string, width: number, height: number) {
  const cdp = yield* connect(endpoint);
  const { browserContextId } = yield* cdp.send(ContextCreated, "Target.createBrowserContext");
  yield* Effect.addFinalizer(() => cdp.notify("Target.disposeBrowserContext", { browserContextId }));
  const { targetId } = yield* cdp.send(TargetCreated, "Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = yield* cdp.send(Attached, "Target.attachToTarget", { targetId, flatten: true });
  yield* cdp.send(Ignored, "Page.enable", {}, sessionId);
  yield* cdp.send(Ignored, "Page.navigate", { url }, sessionId);
  // The size goes with the screencast: started without it, the stream sets the viewport back to 1280 by 720.
  yield* cdp.send(Ignored, "Page.startScreencast", { format: "png", maxWidth: width, maxHeight: height }, sessionId);

  const mouse = (params: object) => cdp.send(Ignored, "Input.dispatchMouseEvent", params, sessionId).pipe(Effect.asVoid);
  const page: Page = {
    frames: cdp.events.pipe(
      Stream.filter((event) => event.sessionId === sessionId && event.method === "Page.screencastFrame"),
      Stream.map((event) => event.params),
      Stream.filterMap(decodeFrame),
      Stream.map(({ data, sessionId: frame }) => ({
        png: data,
        ack: cdp.notify("Page.screencastFrameAck", { sessionId: frame }, sessionId),
      })),
    ),
    click: (x, y) =>
      Effect.andThen(
        mouse({ type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }),
        mouse({ type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }),
      ),
    scroll: (x, y, deltaY) => mouse({ type: "mouseWheel", x, y, deltaX: 0, deltaY }),
  };
  return page;
});
