// Players who join the dev network (`mk server --network`) right after one another, through the relay. First as bare
// logins, which show what Velocity answers each, then as real clients in a Minekube daemon started for the test,
// which must both land in the lobby. Run with `bun run test:e2e` from the repo root. Local only: it needs the dev
// network and Java 25.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultNetwork } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { devNetwork, readProperties } from "@minekube/cli/server";
import { describe, expect, test } from "bun:test";
import { Array, Console, Deferred, Effect, Layer, Path, Schedule, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}
class LoginFailed extends Schema.TaggedError<LoginFailed, { readonly brand: unique symbol }>()("LoginFailed", { message: Schema.String }) {}

/** A daemon on a free port for this test, and the HttpClient that reaches it. */
const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  let rest = value >>> 0;
  do {
    const byte = rest & 0x7f;
    rest >>>= 7;
    bytes.push(rest === 0 ? byte : byte | 0x80);
  } while (rest !== 0);
  return bytes;
};
const readVarint = (bytes: Uint8Array, offset: number) => {
  let value = 0;
  for (let i = 0; i < 5 && offset + i < bytes.length; i++) {
    const byte = bytes[offset + i];
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return { value, next: offset + i + 1 };
  }
  return undefined;
};
const frame = (body: ReadonlyArray<number>) => [...varint(body.length), ...body];
const text = (value: string) => {
  const bytes = [...new TextEncoder().encode(value)];
  return [...varint(bytes.length), ...bytes];
};

/** Protocol 772 (Minecraft 1.21.7 and 1.21.8): Velocity serves it, and its Login Start is a name and a UUID. */
const protocol = 772;

/** What a server answers a login first: a disconnect with its reason, or a step on (compression, success, encryption). */
type Answer = { readonly _tag: "Disconnected"; readonly reason: string } | { readonly _tag: "Accepted"; readonly packet: number };

/**
 * Logs `name` in at `port` on this machine, as a client's first packets do, and returns the server's first answer.
 * The connection stays open until the scope closes, as a player who goes on joining.
 */
const login = Effect.fn("login")(function* (port: number, name: string) {
  const answer = yield* Deferred.make<Answer, LoginFailed>();
  const fail = (message: string) => {
    Deferred.doneUnsafe(answer, Effect.fail(LoginFailed.make({ message: `${name}: ${message}` })));
  };
  let buffer = new Uint8Array(0);
  const handshake = frame([0x00, ...varint(protocol), ...text("localhost"), port >> 8, port & 0xff, 0x02]);
  const start = frame([0x00, ...text(name), ...Array.makeBy(16, () => 0)]);
  const socket = yield* Effect.tryPromise({
    try: () =>
      Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          open: (opened) => {
            opened.write(new Uint8Array([...handshake, ...start]));
          },
          data: (_socket, chunk) => {
            const joined = new Uint8Array(buffer.length + chunk.length);
            joined.set(buffer);
            joined.set(chunk, buffer.length);
            buffer = joined;
            const length = readVarint(buffer, 0);
            if (length === undefined || buffer.length < length.next + length.value) return;
            const id = readVarint(buffer, length.next);
            if (id === undefined) return;
            const size = readVarint(buffer, id.next);
            const reason = size === undefined ? "" : new TextDecoder().decode(buffer.subarray(size.next, size.next + size.value));
            const first: Answer = id.value === 0x00 ? { _tag: "Disconnected", reason } : { _tag: "Accepted", packet: id.value };
            Deferred.doneUnsafe(answer, Effect.succeed(first));
          },
          error: (_socket, error) => {
            fail(error.message);
          },
          close: () => {
            fail("the connection closed without an answer");
          },
        },
      }),
    catch: (error) => LoginFailed.make({ message: `${name}: ${globalThis.String(error)}` }),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => socket.end()));
  return yield* Deferred.await(answer).pipe(
    Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(LoginFailed.make({ message: `${name}: no answer within 20 s` })) }),
  );
});

describe("players joining one right after another", () => {
  test("each login through the relay gets past the proxy", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { proxy } = yield* devNetwork;
      const answers = yield* Effect.forEach(["First", "Second", "Third"], (name) => login(proxy.port, name), { concurrency: 1 });
      expect(answers).toEqual([
        { _tag: "Accepted", packet: 0x03 },
        { _tag: "Accepted", packet: 0x03 },
        { _tag: "Accepted", packet: 0x03 },
      ]);
    }).pipe(Effect.scoped)), 60_000);

  test("two clients started together both land in the lobby", () =>
    Effect.runPromise(Effect.gen(function* () {
      const path = yield* Path.Path;
      const network = yield* devNetwork;
      const root = yield* defaultNetwork;
      const found = Array.findFirst(network.servers, (server) => server.name === "lobby");
      if (found._tag === "None") return yield* Effect.die(new Error("The dev network has no lobby"));
      const lobby = found.value;
      const password = (yield* readProperties(path.join(root, lobby.name))).get("rcon.password") ?? "";
      const target = { host: "127.0.0.1", port: lobby.rconPort, password };
      const api = yield* HttpApiClient.make(Api);

      /** Waits until `player` is in the lobby, by asking it over RCON whom it has. */
      const inLobby = (player: string) =>
        rcon(target, "list").pipe(
          Effect.filterOrFail(String.includes(player), () => NotYet.make({ waitingFor: `${player} in the lobby` })),
          Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 4 * 180 }),
        );
      const players = ["Alex", "Sam"];
      for (const player of players) {
        yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
        yield* api.clients.create({ payload: { name: player, server: `localhost:${network.proxy.port}`, bundles: {} } });
        yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
      }
      yield* Effect.forEach(players, inLobby, { concurrency: "unbounded" });
      const list = yield* rcon(target, "list");
      yield* Console.log(list);
      for (const player of players) expect(list).toContain(player);
    }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 600_000);
});
