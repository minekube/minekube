import { describe, expect, it } from "bun:test";
import { Array, Clock, Effect, Fiber, Layer, Option, Schedule, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { Socket } from "effect/socket";
import { Backend, closesAt, layerAt } from "../src/Backend.ts";
import { FriendsApi, PlayerId } from "../src/FriendsApi.ts";
import * as Friends from "./Friends.ts";

const alex = PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");
const sam = PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af");
const lobby: Friends.Caller = { instance: "1f7a9b0c2d3e4f5061728394a5b6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e", labels: { stage: "lobby" }, expiresAt: Number.MAX_SAFE_INTEGER };

type Listener = (event: Socket.WebSocketEvent) => void;

/**
 * A WebSocket connection in memory, its ends open from the start. As a Worker's `WebSocketPair`, an end holds what
 * comes in until it is accepted, and hands it on after.
 */
const pair = () => {
  const end = () => {
    const listeners = new Map<string, Set<Listener>>();
    const held: Array<Socket.WebSocketEvent> = [];
    const state = { readyState: 1, accepted: false };
    const emit = (type: string, event: Socket.WebSocketEvent) => {
      if (type === "message" && !state.accepted) held.push(event);
      else listeners.get(type)?.forEach((listener) => listener(event));
    };
    return {
      state,
      emit,
      accept: () => {
        state.accepted = true;
        queueMicrotask(() => {
          for (const event of held.splice(0)) emit("message", event);
        });
      },
      listen: (type: string, listener: Listener) => void listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)),
      unlisten: (type: string, listener: Listener) => void listeners.get(type)?.delete(listener),
    };
  };
  const ends = [end(), end()] as const;
  const socket = (self: 0 | 1) => {
    const [mine, theirs] = self === 0 ? ends : [ends[1], ends[0]];
    const closed = (code: number, reason: string) => {
      for (const one of [mine, theirs]) {
        if (one.state.readyState === 3) continue;
        one.state.readyState = 3;
        one.emit("close", { code, reason });
      }
    };
    return {
      get readyState() {
        return mine.state.readyState;
      },
      accept: mine.accept,
      addEventListener: mine.listen,
      removeEventListener: mine.unlisten,
      send: (data: string | Uint8Array<ArrayBuffer>) => queueMicrotask(() => theirs.emit("message", { data })),
      close: (code = 1000, reason = "") => queueMicrotask(() => closed(code, reason)),
    } satisfies Socket.WebSocketLike & { readonly accept: () => void };
  };
  return { server: socket(0), client: socket(1) };
};

/** The claims of a token the lobby reads: when it was made (`iat`) and runs out (`exp`), in Unix seconds. */
const Claims = Schema.StringFromBase64Url.pipe(Schema.decodeTo(Schema.fromJsonString(Schema.Struct({ iat: Schema.Finite, exp: Schema.Finite }))));

/** A token as a connector makes it, for what the lobby reads of it; not signed. */
const token = (claims: { readonly iat: number; readonly exp: number }) =>
  Effect.map(Schema.encodeEffect(Claims)(claims), (payload) => `e30.${payload}.signature`).pipe(Effect.orDie);

/** The token a server offers, its second WebSocket protocol. */
const offeredToken = (offered: Socket.WebSocketConstructorOptions | undefined) =>
  Array.isArray(offered) ? offered[1] ?? "" : "";

const memory = (): Friends.Storage => {
  const values = new Map<string, unknown>();
  return { get: (key) => values.get(key), put: (key, value) => void values.set(key, value) };
};

describe("a server's connection to the Worker", () => {
  it("serves the backend over one WebSocket, as the lobby's client calls it, and ends with it", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { server, client } = pair();
      client.accept();
      const backend = Friends.make(memory());
      const served = yield* Effect.forkScoped(Friends.serve(backend, lobby, Effect.sync(() => {
        server.accept();
        return server;
      })));

      const offered: Array<unknown> = [];
      const constructor = Layer.succeed(Socket.WebSocketConstructor, (url, protocols) => {
        offered.push([url, protocols]);
        return client;
      });
      yield* Effect.gen(function* () {
        const friends = yield* Backend;
        const greeted = yield* friends.Joined({ player: alex, name: "Alex" });
        expect(greeted).toEqual([]);
        yield* friends.Joined({ player: sam, name: "Sam" });
        const added = yield* friends.Add({ player: alex, name: "Sam" });
        expect(added).toEqual({ name: "Sam", online: { server: lobby.instance, stage: "lobby" } });
      }).pipe(Effect.provide(layerAt("http://memory", Effect.succeed("signed"), Effect.succeed([])).pipe(Layer.provide(constructor))));
      // The token goes as a protocol, never in the URL.
      expect(offered).toEqual([["ws://memory/servers", ["friends", "signed"]]]);

      // The lobby's client is gone, so its connection closed: the backend serves it no more, and its players are offline.
      yield* Fiber.join(served);
      const check = yield* RpcTest.makeClient(FriendsApi).pipe(Effect.provide(backend.connect(lobby).handlers));
      // A server reads the friends only of players on it, so Alex joins again: Sam is offline, still a friend.
      const greeted = yield* check.Joined({ player: alex, name: "Alex" });
      expect(greeted).toEqual([]);
      const ofAlex = yield* check.List({ player: alex });
      expect(ofAlex).toEqual([{ name: "Sam" }]);
    }))));

  it("closes a server's connection when its token runs out, so it connects again with a new one", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const { server, client } = pair();
      client.accept();
      const closed: Array<number> = [];
      client.addEventListener("close", (event) => void closed.push(event.code ?? 0));
      const backend = Friends.make(memory());
      const now = yield* Clock.currentTimeMillis;
      const soon: Friends.Caller = { ...lobby, expiresAt: now + 200 };
      yield* Friends.serve(backend, soon, Effect.sync(() => {
        server.accept();
        return server;
      })).pipe(Effect.timeout("5 seconds"));
      // The close reaches the other end as a WebSocket's would: a moment later.
      yield* Effect.sleep("20 millis");
      expect(closed).toEqual([4001]);
    }))));

  it("announces the server's players again on each new connection, as after its token ran out", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const backend = Friends.make(memory());
      const now = yield* Clock.currentTimeMillis;
      let connections = 0;
      const services = yield* Effect.context<never>();
      // Each connection is a new pair, served by the backend; the first one's token runs out in 300 ms.
      const constructor = Layer.succeed(Socket.WebSocketConstructor, () => {
        const { server, client } = pair();
        client.accept();
        const caller: Friends.Caller = { ...lobby, expiresAt: connections++ === 0 ? now + 300 : Number.MAX_SAFE_INTEGER };
        Effect.runForkWith(services)(Friends.serve(backend, caller, Effect.sync(() => {
          server.accept();
          return server;
        })));
        return client;
      });
      // The players on the server now, as Paper has them.
      const online = Effect.succeed([{ player: alex, name: "Alex" }, { player: sam, name: "Sam" }]);
      yield* Effect.gen(function* () {
        const friends = yield* Backend;
        yield* friends.Add({ player: alex, name: "Sam" }).pipe(Effect.retry({ times: 50, schedule: Schedule.spaced("20 millis") }));
        // The client connects again on its own after the close, and announces Alex and Sam on the new connection.
        yield* Effect.sleep("50 millis").pipe(Effect.repeat({ until: () => connections > 1, times: 200 }));
        expect(connections).toBeGreaterThan(1);
        const ofAlex = yield* friends.List({ player: alex }).pipe(Effect.retry({ times: 50, schedule: Schedule.spaced("20 millis") }));
        expect(ofAlex).toEqual([{ name: "Sam", online: { server: lobby.instance, stage: "lobby" } }]);
      }).pipe(Effect.provide(layerAt("http://memory", Effect.succeed("signed"), online).pipe(Layer.provide(constructor))));
    }))));

  it("reads when the Worker closes a connection from its token: at its exp, at most 5 minutes after it was made", () =>
    Effect.runPromise(Effect.gen(function* () {
      const early = yield* token({ iat: 100, exp: 160 });
      const late = yield* token({ iat: 100, exp: 1000 });
      expect(Option.getOrUndefined(closesAt(early))).toBe(160_000);
      expect(Option.getOrUndefined(closesAt(late))).toBe(400_000);
      expect(Option.getOrUndefined(closesAt("signed"))).toBeUndefined();
    })));

  it("replaces a connection before its token runs out, so the server's players never go offline", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const backend = Friends.make(memory());
      const closed: Array<number> = [];
      let connections = 0;
      const services = yield* Effect.context<never>();
      // Each token runs out 2 seconds after it was made; the Worker closes the connection then.
      const signed = Effect.flatMap(Clock.currentTimeMillis, (now) => token({ iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 2 }));
      const constructor = Layer.succeed(Socket.WebSocketConstructor, (_, offered) => {
        const { server, client } = pair();
        client.accept();
        client.addEventListener("close", (event) => void closed.push(event.code ?? 0));
        connections++;
        const caller: Friends.Caller = { ...lobby, expiresAt: Option.getOrElse(closesAt(offeredToken(offered)), () => 0) };
        Effect.runForkWith(services)(Friends.serve(backend, caller, Effect.sync(() => {
          server.accept();
          return server;
        })));
        return client;
      });
      const online = Effect.succeed([{ player: alex, name: "Alex" }, { player: sam, name: "Sam" }]);
      yield* Effect.gen(function* () {
        const friends = yield* Backend;
        yield* friends.Add({ player: alex, name: "Sam" }).pipe(Effect.retry({ times: 50, schedule: Schedule.spaced("20 millis") }));
        // Sam stays online through the renewals, as Alex's list shows every 50 ms.
        for (let i = 0; i < 60; i++) {
          const ofAlex = yield* friends.List({ player: alex });
          expect(ofAlex).toEqual([{ name: "Sam", online: { server: lobby.instance, stage: "lobby" } }]);
          yield* Effect.sleep("50 millis");
        }
        expect(connections).toBeGreaterThan(1);
        // The lobby closed each connection it replaced itself, before the Worker had to.
        expect(closed.length).toBeGreaterThan(0);
        expect(Array.filter(closed, (code) => code !== 1000)).toEqual([]);
      }).pipe(Effect.provide(layerAt("http://memory", signed, online, { before: "1500 millis", drain: "20 millis" }).pipe(Layer.provide(constructor))));
    }))));
});
