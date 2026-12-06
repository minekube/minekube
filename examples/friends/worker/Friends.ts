/**
 * The friends backend: who is friends with whom, and who is online on which server. Platform-free, so it runs in
 * `bun test` as it runs in the Durable Object (`index.ts`), which hands it the object's storage and each server's
 * WebSocket with the server it is from.
 */
import { Array, Clock, Deferred, Duration, Effect, Layer, MutableHashMap, Option, Schema, String } from "effect";
import { NetAddress } from "effect/net";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import { type Friend, FriendsApi, PlayerId, UnknownPlayer } from "../src/FriendsApi.ts";

/** The server that calls, as its instance token says: its instance id (`sub`) and its labels. */
export const Caller = Schema.Struct({
  instance: Schema.String,
  /** The server's own labels, as its token says them: what it claims, fine to show, never to decide what it may do. */
  labels: Schema.Record(Schema.String, Schema.String),
  /**
   * When its token runs out (Unix ms), at most 5 minutes after it was made whatever its `exp` says: the connection
   * closes then, and the server connects again with a new one.
   */
  expiresAt: Schema.Finite,
});
export type Caller = typeof Caller.Type;

/** Durable key-value storage: the Durable Object's synchronous `ctx.storage.kv`, or a Map in tests. */
export interface Storage {
  get(key: string): unknown;
  put(key: string, value: string | ReadonlyArray<string>): void;
}

const Friends = Schema.Array(PlayerId);
const decodeFriends = Schema.decodeUnknownOption(Friends);
const decodeName = Schema.decodeUnknownOption(Schema.String);
const decodePlayer = Schema.decodeUnknownOption(PlayerId);

/** Where an online player is: the server (instance id) and its `stage` label. */
type Where = Exclude<Friend["online"], undefined>;

const where = (caller: Caller): Where => {
  const stage = caller.labels["stage"];
  return stage === undefined ? { server: caller.instance } : { server: caller.instance, stage };
};

export type Backend = ReturnType<typeof make>;

/** The backend over `storage`; online players are kept in memory, since they leave when their server's connection does. */
export const make = (storage: Storage) => {
  const online = MutableHashMap.empty<PlayerId, Where>();
  const friendsOf = (player: PlayerId): ReadonlyArray<PlayerId> => Option.getOrElse(decodeFriends(storage.get(`friends:${player}`)), () => []);
  const nameOf = (player: PlayerId) => Option.getOrElse(decodeName(storage.get(`player:${player}`)), () => player);
  const friend = (player: PlayerId): Friend =>
    Option.match(MutableHashMap.get(online, player), {
      onNone: () => ({ name: nameOf(player) }),
      onSome: (at) => ({ name: nameOf(player), online: at }),
    });
  const befriend = (player: PlayerId, other: PlayerId) => {
    const current = friendsOf(player);
    if (!Array.contains(current, other)) storage.put(`friends:${player}`, [...current, other]);
  };

  return {
    /** The RPC handlers for one server's connection: everything it says is about players on `caller`. */
    handlers: (caller: Caller) =>
      FriendsApi.toLayer({
        Joined: ({ player, name }) =>
          Effect.sync(() => {
            storage.put(`player:${player}`, name);
            storage.put(`name:${String.toLowerCase(name)}`, player);
            MutableHashMap.set(online, player, where(caller));
            return Array.map(Array.filter(friendsOf(player), (other) => MutableHashMap.has(online, other)), friend);
          }),
        Left: ({ player }) =>
          Effect.sync(() => {
            const at = MutableHashMap.get(online, player);
            if (Option.isSome(at) && at.value.server === caller.instance) MutableHashMap.remove(online, player);
          }),
        Add: ({ player, name }) =>
          Option.match(decodePlayer(storage.get(`name:${String.toLowerCase(name)}`)), {
            onNone: () => Effect.fail(UnknownPlayer.make({ asked: name })),
            onSome: (other) =>
              Effect.sync(() => {
                befriend(player, other);
                befriend(other, player);
                return friend(other);
              }),
          }),
        List: ({ player }) => Effect.sync(() => Array.map(friendsOf(player), friend)),
      }),

    /** The server's connection ended: its players are offline, unless they moved to another server meanwhile. */
    disconnected: (caller: Caller) =>
      Effect.sync(() => {
        for (const [player, at] of Array.fromIterable(online)) {
          if (at.server === caller.instance) MutableHashMap.remove(online, player);
        }
      }),
  };
};

/**
 * Serves `FriendsApi` to the server `caller` on the WebSocket `accept` gives, until it closes; then that server's
 * players are offline. One RPC server per connection, so each handler knows whom it answers. `accept` runs as the
 * server starts reading, so no message comes before it listens: a Worker's socket holds them until `accept()`.
 */
export const serve = (backend: Backend, caller: Caller, accept: Effect.Effect<Socket.WebSocketLike>) =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<void>();
    const connection = yield* Socket.fromWebSocket(accept, { disableReconnects: true });
    // A socket server with this one connection: the RPC protocol takes its sockets from one.
    const server = SocketServer.SocketServer.of({
      address: NetAddress.unixPathAddress(`friends/${caller.instance}`),
      run: (handler) => handler(connection).pipe(Effect.exit, Effect.andThen(Deferred.succeed(closed, undefined)), Effect.andThen(Effect.never)),
    });
    yield* Layer.build(RpcServer.layer(FriendsApi).pipe(
      Layer.provide(backend.handlers(caller)),
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide([RpcSerialization.layerJson, Layer.succeed(SocketServer.SocketServer, server)]),
    ));
    // Until the server goes, or its token runs out: it connects again then, with a new token, which the Worker checks.
    const remaining = caller.expiresAt - (yield* Clock.currentTimeMillis);
    const expired = yield* Effect.raceFirst(Deferred.await(closed).pipe(Effect.as(false)), Effect.sleep(Duration.millis(Math.max(0, remaining))).pipe(Effect.as(true)));
    if (expired) {
      const writer = yield* connection.writer;
      yield* Effect.ignore(writer.write(new Socket.CloseEvent(4001, "The token ran out: connect again with a new one")));
    }
  }).pipe(Effect.scoped, Effect.ensuring(backend.disconnected(caller)));
