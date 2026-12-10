/**
 * Learning tests: how Bun's fetch and WebSocket reach a server on a Unix socket, which the node's local interfaces rest
 * on. Written in Effect's own HTTP and socket modules, which run on Bun's server, fetch and WebSocket underneath.
 */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { FetchHttpClient, HttpClient, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";

/** Answers a request, or the first message on an upgraded WebSocket, with the Host it arrived with. */
const echoHost = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const host = request.headers["host"] ?? "";
  if (request.headers["upgrade"] !== "websocket") return HttpServerResponse.text(host);
  const socket = yield* request.upgrade;
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  yield* reader.pull;
  yield* writer.write(host);
  return HttpServerResponse.empty();
}).pipe(Effect.scoped, Effect.orDie);

/** Serves `echoHost` on a fresh Unix socket for the rest of the test, and gives its path. */
const serve = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const socket = path.join(directory, "node.sock");
  const server = yield* BunHttpServer.make({ unix: socket });
  yield* server.serve(echoHost);
  return socket;
});

layer(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal))((it) => {
  it.effect("fetch over a Unix socket keeps the URL's host as Host", () =>
    Effect.gen(function* () {
      const socket = yield* serve;
      // Bun's fetch takes the socket in its init; Effect's fetch client passes the init through.
      const init: BunFetchRequestInit = { unix: socket };
      const response = yield* HttpClient.get("http://friends.example/rpc").pipe(Effect.provideService(FetchHttpClient.RequestInit, init));
      const host = yield* response.text;
      expect(host).toBe("friends.example");
    }));

  it.effect("WebSocket over ws+unix sends Host: localhost", () =>
    Effect.gen(function* () {
      const path = yield* serve;
      const socket = yield* Socket.makeWebSocket(`ws+unix://${path}:/rpc`);
      const writer = yield* socket.writer;
      const reader = yield* socket.reader;
      yield* writer.write("hi");
      const [first] = yield* reader.pull;
      const host = typeof first === "string" ? first : new TextDecoder().decode(first);
      expect(host).toBe("localhost");
    }));
});
