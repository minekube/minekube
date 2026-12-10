/** Learning tests: how Bun's fetch and WebSocket reach a server on a Unix socket, which the node's local interfaces rest on. */
import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Deferred, Effect, FileSystem, Path } from "effect";

/** A server on a fresh Unix socket that answers each request, and each WebSocket message, with the Host it arrived with. */
const serve = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const socket = path.join(directory, "node.sock");
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve<{ readonly host: string }, never>({
        unix: socket,
        fetch: (request, server) =>
          server.upgrade(request, { data: { host: request.headers.get("host") ?? "" } }) ? undefined : new Response(request.headers.get("host")),
        websocket: {
          message: (ws) => {
            ws.send(ws.data.host);
          },
        },
      })
    ),
    (server) => Effect.promise(() => server.stop(true)),
  );
  return socket;
});

layer(BunServices.layer)((it) => {
  it.effect("fetch over a Unix socket keeps the URL's host as Host", () =>
    Effect.gen(function* () {
      const socket = yield* serve;
      // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Bun's own fetch is what this learning test is about
      const host = yield* Effect.promise(() => fetch("http://friends.example/rpc", { unix: socket }).then((response) => response.text()));
      expect(host).toBe("friends.example");
    }));

  it.effect("WebSocket over ws+unix sends Host: localhost", () =>
    Effect.gen(function* () {
      const socket = yield* serve;
      const answer = yield* Deferred.make<string>();
      const ws = yield* Effect.acquireRelease(Effect.sync(() => new WebSocket(`ws+unix://${socket}:/rpc`)), (open) => Effect.sync(() => open.close()));
      ws.addEventListener("open", () => ws.send("hi"));
      ws.addEventListener("message", (event) => Deferred.doneUnsafe(answer, Effect.succeed(String(event.data))));
      const host = yield* Deferred.await(answer);
      expect(host).toBe("localhost");
    }));
});
