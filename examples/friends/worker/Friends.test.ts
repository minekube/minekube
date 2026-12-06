import { describe, expect, it } from "bun:test";
import { Effect, type Scope } from "effect";
import { RpcTest } from "effect/rpc";
import { FriendsApi, PlayerId, UnknownPlayer } from "../src/FriendsApi.ts";
import * as Friends from "./Friends.ts";

const alex = PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");
const sam = PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af");
const lobby: Friends.Caller = { instance: "1f7a9b0c2d3e4f5061728394a5b6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e", labels: { stage: "lobby" }, expiresAt: Number.MAX_SAFE_INTEGER };
const arena: Friends.Caller = { instance: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d", labels: { stage: "arena" }, expiresAt: Number.MAX_SAFE_INTEGER };

/** Storage as the Durable Object's synchronous key-value API has it. */
const memory = (): Friends.Storage => {
  const values = new Map<string, unknown>();
  return { get: (key) => values.get(key), put: (key, value) => void values.set(key, value) };
};

/** A client of the backend as `caller` calls it. */
const clientOf = (backend: Friends.Backend, caller: Friends.Caller) => RpcTest.makeClient(FriendsApi).pipe(Effect.provide(backend.handlers(caller)));

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

describe("the friends backend", () => {
  it("knows who is online where, by the server that says so", () =>
    run(Effect.gen(function* () {
      const backend = Friends.make(memory());
      const fromLobby = yield* clientOf(backend, lobby);
      const fromArena = yield* clientOf(backend, arena);
      yield* fromLobby.Joined({ player: alex, name: "Alex" });
      yield* fromArena.Joined({ player: sam, name: "Sam" });
      const added = yield* fromLobby.Add({ player: alex, name: "sam" });
      expect(added).toEqual({ name: "Sam", online: { server: arena.instance, stage: "arena" } });
      const ofSam = yield* fromArena.List({ player: sam });
      expect(ofSam).toEqual([{ name: "Alex", online: { server: lobby.instance, stage: "lobby" } }]);

      // A server speaks only for its own players: the arena cannot take Alex offline in the lobby.
      yield* fromArena.Left({ player: alex });
      const stillThere = yield* fromArena.List({ player: sam });
      expect(stillThere).toEqual([{ name: "Alex", online: { server: lobby.instance, stage: "lobby" } }]);
      yield* fromLobby.Left({ player: alex });
      const gone = yield* fromArena.List({ player: sam });
      expect(gone).toEqual([{ name: "Alex" }]);

      // Joining shows the friends online.
      const greeted = yield* fromLobby.Joined({ player: alex, name: "Alex" });
      expect(greeted).toEqual([{ name: "Sam", online: { server: arena.instance, stage: "arena" } }]);
    })));

  it("keeps friendships in storage, and refuses players it never saw", () =>
    run(Effect.gen(function* () {
      const storage = memory();
      const first = yield* clientOf(Friends.make(storage), lobby);
      yield* first.Joined({ player: alex, name: "Alex" });
      yield* first.Joined({ player: sam, name: "Sam" });
      yield* first.Add({ player: alex, name: "Sam" });
      const unknown = yield* Effect.flip(first.Add({ player: alex, name: "Steve" }));
      expect(unknown).toEqual(UnknownPlayer.make({ asked: "Steve" }));

      // A new instance of the object, as after an eviction, has the friendships, and nobody online.
      const again = yield* clientOf(Friends.make(storage), lobby);
      const ofSam = yield* again.List({ player: sam });
      expect(ofSam).toEqual([{ name: "Alex" }]);
    })));

  it("takes a server's players offline when its connection ends", () =>
    run(Effect.gen(function* () {
      const backend = Friends.make(memory());
      const fromLobby = yield* clientOf(backend, lobby);
      const fromArena = yield* clientOf(backend, arena);
      yield* fromLobby.Joined({ player: alex, name: "Alex" });
      yield* fromArena.Joined({ player: sam, name: "Sam" });
      yield* fromLobby.Add({ player: alex, name: "Sam" });
      yield* backend.disconnected(arena);
      const ofAlex = yield* fromLobby.List({ player: alex });
      expect(ofAlex).toEqual([{ name: "Sam" }]);
    })));
});
