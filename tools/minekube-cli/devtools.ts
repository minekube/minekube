import { DevToolsServer } from "@effect/ui-devtools/node";
import { Console, Duration, Effect, FileSystem, Layer, Path, Schedule } from "effect";

interface Feed {
  readonly socket: WebSocket;
  offset: number;
  partial: string;
}

/**
 * Streams every game recording the server writes from now on to the Effect UI devtools, one
 * session per recording. A recording starts with the Wire `Hello`, so its lines are sent as they
 * are, in order, the way `MessageLog.socket` sends a live log.
 */
const relay = (server: string, endpoint: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.join(server, "plugins/MinekubeGames/recordings");
    const since = Date.now();
    const feeds = new Map<string, Feed>();
    yield* Effect.addFinalizer(() => Effect.sync(() => feeds.forEach(({ socket }) => socket.close())));

    const open = (file: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const socket = new WebSocket(endpoint, { headers: { origin: "http://127.0.0.1" } } as never);
        socket.addEventListener("open", () => resolve(socket), { once: true });
        socket.addEventListener("error", () => reject(new Error(`devtools refused ${file}`)), { once: true });
      });

    const poll = Effect.gen(function* () {
      const games = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
      for (const game of games) {
        const names = yield* fs.readDirectory(path.join(root, game)).pipe(Effect.orElseSucceed(() => []));
        for (const name of names.filter((name) => name.endsWith(".ndjson"))) {
          const file = path.join(root, game, name);
          const info = yield* fs.stat(file);
          let feed = feeds.get(file);
          if (feed === undefined) {
            const modified = info.mtime._tag === "Some" ? info.mtime.value.getTime() : 0;
            if (modified < since) continue;
            const socket = yield* Effect.tryPromise(() => open(file));
            feed = { socket, offset: 0, partial: "" };
            feeds.set(file, feed);
            yield* Console.log(`devtools: following ${game}/${name}`);
          }
          const size = Number(info.size);
          if (size <= feed.offset) continue;
          const bytes = yield* fs.readFile(file);
          const text = feed.partial + new TextDecoder().decode(bytes.subarray(feed.offset, size));
          feed.offset = size;
          const lines = text.split("\n");
          feed.partial = lines.pop() ?? "";
          for (const line of lines) if (line !== "") feed.socket.send(line);
        }
      }
    }).pipe(Effect.catchCause((cause) => Console.error(`devtools relay: ${cause}`)));

    yield* poll.pipe(Effect.repeat(Schedule.spaced(Duration.millis(250))));
  });

/** Runs the Effect UI devtools for the dev server: the read-only inspector page, `/mcp` for agents, and the relay. */
export const devtools = (server: string) =>
  Effect.gen(function* () {
    const url = DevToolsServer.url();
    yield* Layer.build(DevToolsServer.layer());
    yield* Console.log(`Effect UI devtools: ${url} (read-only), MCP for agents: ${url}/mcp`);
    yield* relay(server, `${url.replace(/^http/, "ws")}/log`);
  }).pipe(Effect.scoped);
