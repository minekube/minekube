import { DevToolsServer } from "@effect/ui-devtools/node";
import { Array, Cause, Clock, Console, Effect, FileSystem, Layer, Path, Schedule, Schema, Stream, String } from "effect";
import { recordings } from "./tail.ts";

/** A directory of recordings (`<root>/<bundle>/<start>-<revision>.ndjson`) and what the devtools call it. */
export interface Recordings {
  readonly label: string;
  readonly root: string;
}

class DevtoolsRefused extends Schema.TaggedError<DevtoolsRefused, { readonly brand: unique symbol }>()("DevtoolsRefused", { file: Schema.String }) {
  override get message() {
    return `devtools refused ${this.file}`;
  }
}

/**
 * Streams every recording written from now on to the Effect UI devtools, one session per recording:
 * the platforms' bundles (`roots`), and when `clients` is given, the bundles of every client in it
 * (`.dev/clients/<name>`), so a player-view test shows both sides. A recording starts with the Wire
 * `Hello`, so its lines are sent as they are, in order, the way `MessageLog.socket` sends a live log.
 */
const relay = (fixed: ReadonlyArray<Recordings>, clients: string | undefined, endpoint: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const since = yield* Clock.currentTimeMillis;
    const sockets = new Map<string, WebSocket>();
    yield* Effect.addFinalizer(() => Effect.sync(() => sockets.forEach((socket) => socket.close())));

    /** Recording roots by label: the platforms', then each client's, including clients created later. */
    const followed = new Set<string>();
    const clientRoots = clients === undefined
      ? Effect.succeed([])
      : fs.readDirectory(clients).pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
        Effect.map((names) => Array.map(names, (name) => ({ label: name, root: path.join(clients, name, "minekube/recordings") }))),
      );
    const roots = Stream.fromEffectSchedule(
      Effect.map(clientRoots, (found) => [...fixed, ...found]),
      Schedule.spaced("1 second"),
    ).pipe(
      Stream.flattenIterable,
      Stream.filter(({ root }) => !followed.has(root) && followed.add(root).has(root)),
    );

    const open = (file: string) =>
      Effect.callback<WebSocket, DevtoolsRefused>((resume) => {
        // The DOM lib in this program hides Bun's WebSocket constructor, which takes headers.
        const socket = new WebSocket(endpoint, { headers: { origin: "http://127.0.0.1" } } as never);
        socket.addEventListener("open", () => resume(Effect.succeed(socket)), { once: true });
        socket.addEventListener("error", () => resume(Effect.fail(DevtoolsRefused.make({ file }))), { once: true });
      });

    yield* roots.pipe(
      Stream.flatMap(({ label, root }) => Stream.map(recordings(root, since), (recorded) => ({ label, ...recorded })), { concurrency: "unbounded" }),
      Stream.runForEach(({ label, bundle, file, line }) =>
        Effect.gen(function* () {
          let socket = sockets.get(file);
          if (socket === undefined) {
            socket = yield* open(file);
            sockets.set(file, socket);
            yield* Console.log(`devtools: following ${label} ${bundle}/${path.basename(file)}`);
          }
          socket.send(line);
        }).pipe(Effect.catchCause((cause) => Console.error(`devtools relay: ${Cause.pretty(cause)}`)))
      ),
    );
  });

/**
 * Runs the Effect UI devtools for the dev servers on `port`: the read-only inspector page, `/mcp` for agents, and
 * the relay. When another `mk` already serves them (the dev server next to a network), the relay feeds
 * that one, so one page and one MCP endpoint show every part.
 */
export const devtools = Effect.fn("devtools")(function* (port: number, roots: ReadonlyArray<Recordings>, clients?: string) {
    // oxlint-disable-next-line effecttsgo/experimental-api-usage -- the devtools server ships only as experimental, and it is what this command runs.
    const url = DevToolsServer.url({ port });
    // oxlint-disable-next-line effecttsgo/experimental-api-usage -- the devtools server ships only as experimental, and it is what this command runs.
    const started = yield* Layer.build(DevToolsServer.layer({ port })).pipe(Effect.as(true), Effect.orElseSucceed(() => false));
    yield* Console.log(started
      ? `Effect UI devtools: ${url} (read-only), MCP for agents: ${url}/mcp`
      : `Effect UI devtools already run at ${url}; sending ${Array.join(Array.map(roots, ({ label }) => label), ", ")} there`);
    yield* relay(roots, clients, `${String.replace(url, /^http/, "ws")}/log`);
}, Effect.scoped);
