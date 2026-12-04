import { DevToolsServer } from "@effect/ui-devtools/node";
import { Console, Effect, FileSystem, Layer, Path, Schedule, Stream } from "effect";
import { recordings } from "./tail.ts";

/**
 * Streams every recording written from now on to the Effect UI devtools, one session per recording:
 * the server's games, and the bundles of every client next to it (`.dev/clients/<name>`), so a
 * player-view test shows both sides. A recording starts with the Wire `Hello`, so its lines are
 * sent as they are, in order, the way `MessageLog.socket` sends a live log.
 */
const relay = (server: string, endpoint: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const clients = path.join(server, "../clients");
    const since = Date.now();
    const sockets = new Map<string, WebSocket>();
    yield* Effect.addFinalizer(() => Effect.sync(() => sockets.forEach((socket) => socket.close())));

    /** Recording roots by label: the server's, then each client's, including clients created later. */
    const followed = new Set<string>();
    const roots = Stream.fromEffectSchedule(
      Effect.map(fs.readDirectory(clients).pipe(Effect.orElseSucceed(() => [])), (names) => [
        { label: "server", root: path.join(server, "plugins/MinekubeGames/recordings") },
        ...names.map((name) => ({ label: name, root: path.join(clients, name, "minekube/recordings") })),
      ]),
      Schedule.spaced("1 second"),
    ).pipe(
      Stream.flattenIterable,
      Stream.filter(({ root }) => !followed.has(root) && followed.add(root).has(root)),
    );

    const open = (file: string) =>
      Effect.tryPromise(() =>
        new Promise<WebSocket>((resolve, reject) => {
          const socket = new WebSocket(endpoint, { headers: { origin: "http://127.0.0.1" } } as never);
          socket.addEventListener("open", () => resolve(socket), { once: true });
          socket.addEventListener("error", () => reject(new Error(`devtools refused ${file}`)), { once: true });
        })
      );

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
        }).pipe(Effect.catchCause((cause) => Console.error(`devtools relay: ${cause}`)))
      ),
    );
  });

/** Runs the Effect UI devtools for the dev server: the read-only inspector page, `/mcp` for agents, and the relay. */
export const devtools = (server: string) =>
  Effect.gen(function* () {
    const url = DevToolsServer.url();
    yield* Layer.build(DevToolsServer.layer());
    yield* Console.log(`Effect UI devtools: ${url} (read-only), MCP for agents: ${url}/mcp`);
    yield* relay(server, `${url.replace(/^http/, "ws")}/log`);
  }).pipe(Effect.scoped);
