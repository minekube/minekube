import { DevToolsServer } from "@effect/ui-devtools/node";
import { Console, Duration, Effect, FileSystem, Layer, Path, Schedule } from "effect";

interface Feed {
  readonly socket: WebSocket;
  offset: number;
  partial: string;
}

/**
 * Streams every recording written from now on to the Effect UI devtools, one session per recording:
 * the server's games, and the bundles of every `mk client` next to it (`.dev/clients/<name>`), so a
 * player-view test shows both sides. A recording starts with the Wire `Hello`, so its lines are
 * sent as they are, in order, the way `MessageLog.socket` sends a live log.
 */
const relay = (server: string, endpoint: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const clients = path.join(server, "../clients");
    /** Recording roots by label: the server's, then each client's. */
    const roots = Effect.map(fs.readDirectory(clients).pipe(Effect.orElseSucceed(() => [])), (names) => [
      { label: "server", root: path.join(server, "plugins/MinekubeGames/recordings") },
      ...names.map((name) => ({ label: name, root: path.join(clients, name, "minekube/recordings") })),
    ]);
    const since = Date.now();
    const feeds = new Map<string, Feed>();
    yield* Effect.addFinalizer(() => Effect.sync(() => feeds.forEach(({ socket }) => socket.close())));

    const open = (file: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const socket = new WebSocket(endpoint, { headers: { origin: "http://127.0.0.1" } } as never);
        socket.addEventListener("open", () => resolve(socket), { once: true });
        socket.addEventListener("error", () => reject(new Error(`devtools refused ${file}`)), { once: true });
      });

    /** Sends the new lines of every recording under `root`, one feed per file. */
    const follow = (label: string, root: string) =>
      Effect.gen(function* () {
        for (const bundle of yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))) {
          const names = yield* fs.readDirectory(path.join(root, bundle)).pipe(Effect.orElseSucceed(() => []));
          for (const name of names.filter((name) => name.endsWith(".ndjson"))) {
            const file = path.join(root, bundle, name);
            const info = yield* fs.stat(file);
            let feed = feeds.get(file);
            if (feed === undefined) {
              const modified = info.mtime._tag === "Some" ? info.mtime.value.getTime() : 0;
              if (modified < since) continue;
              const socket = yield* Effect.tryPromise(() => open(file));
              feed = { socket, offset: 0, partial: "" };
              feeds.set(file, feed);
              yield* Console.log(`devtools: following ${label} ${bundle}/${name}`);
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
      });

    const poll = Effect.gen(function* () {
      for (const { label, root } of yield* roots) yield* follow(label, root);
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
