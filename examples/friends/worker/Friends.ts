/**
 * The friends backend: who is friends with whom, and who is online on which server. Platform-free, so it runs in
 * `bun test` as it runs in the Durable Object (`index.ts`), which hands it the object's storage and each server's
 * WebSocket with the server it is from.
 */
import { Array, Clock, Deferred, Duration, Effect, Layer, MutableHashMap, Option, Schema, String } from "effect";
import { NetAddress } from "effect/net";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import { type Friend, FriendsApi, NotHere, PlayerId, UnknownPlayer } from "../src/FriendsApi.ts";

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

/** An online player: where, and the connection of that server that announced them, which takes them along when it ends. */
interface Online {
  readonly at: Where;
  readonly connection: number;
}

export type Backend = ReturnType<typeof make>;

/**
 * One connection of a server: the RPC handlers it is served by, and `disconnected`, after which its players are
 * offline, unless a newer connection, of this server or another, announced them since.
 */
export type Connection = ReturnType<Backend["connect"]>;

/** The backend over `storage`; online players are kept in memory, since they leave when their server's connection does. */
export const make = (storage: Storage) => {
  const online = MutableHashMap.empty<PlayerId, Online>();
  let connections = 0;
  const friendsOf = (player: PlayerId): ReadonlyArray<PlayerId> => Option.getOrElse(decodeFriends(storage.get(`friends:${player}`)), () => []);
  const nameOf = (player: PlayerId) => Option.getOrElse(decodeName(storage.get(`player:${player}`)), () => player);
  const friend = (player: PlayerId): Friend =>
    Option.match(MutableHashMap.get(online, player), {
      onNone: () => ({ name: nameOf(player) }),
      onSome: ({ at }) => ({ name: nameOf(player), online: at }),
    });
  /** `player`, if they play on the server of `caller`: what that server says about them, the backend believes. */
  const here = (caller: Caller, player: PlayerId) =>
    Option.exists(MutableHashMap.get(online, player), ({ at }) => at.server === caller.instance)
      ? Effect.succeed(player)
      : Effect.fail(NotHere.make({ player }));
  /**
   * Gives `name` to `player`, unless another player has it: Minecraft names move between players only after one
   * changes theirs, which its next join tells.
   */
  const name = (player: PlayerId, given: string) => {
    storage.put(`player:${player}`, given);
    const key = `name:${String.toLowerCase(given)}`;
    const holder = decodePlayer(storage.get(key));
    const held = Option.exists(holder, (other) => other !== player && String.toLowerCase(nameOf(other)) === String.toLowerCase(given));
    if (!held) storage.put(key, player);
  };
  const befriend = (player: PlayerId, other: PlayerId) => {
    const current = friendsOf(player);
    if (!Array.contains(current, other)) storage.put(`friends:${player}`, [...current, other]);
  };

  /** The RPC handlers for one connection of the server of `caller`. */
  const handlers = (caller: Caller, connection: number) =>
    FriendsApi.toLayer({
      Joined: ({ player, name: given }) =>
        Effect.sync(() => {
          name(player, given);
          MutableHashMap.set(online, player, { at: where(caller), connection });
          return Array.map(Array.filter(friendsOf(player), (other) => MutableHashMap.has(online, other)), friend);
        }),
      Left: ({ player }) =>
        Effect.sync(() => {
          if (Option.exists(MutableHashMap.get(online, player), ({ at }) => at.server === caller.instance)) MutableHashMap.remove(online, player);
        }),
      Add: ({ player, name: asked }) =>
        Effect.andThen(here(caller, player), () =>
          Option.match(decodePlayer(storage.get(`name:${String.toLowerCase(asked)}`)), {
            onNone: () => Effect.fail(UnknownPlayer.make({ asked })),
            onSome: (other) =>
              Effect.sync(() => {
                befriend(player, other);
                befriend(other, player);
                return friend(other);
              }),
          })),
      List: ({ player }) => Effect.map(here(caller, player), () => Array.map(friendsOf(player), friend)),
    });

  return {
    /**
     * A new connection of the server of `caller`. The backend believes what the server says about its players (a
     * member server vouches for them), but reads and changes friends only of those it said joined it. The server
     * announces its players again on each connection, so they stay online across one that ends after the next began.
     */
    connect: (caller: Caller) => {
      const connection = ++connections;
      return {
        handlers: handlers(caller, connection),
        disconnected: Effect.sync(() => {
          for (const [player, { connection: by }] of Array.fromIterable(online)) {
            if (by === connection) MutableHashMap.remove(online, player);
          }
        }),
      };
    },
  };
};

/**
 * Serves `FriendsApi` to the server `caller` on the WebSocket `accept` gives, until it closes; then that server's
 * players are offline. One RPC server per connection, so each handler knows whom it answers. `accept` runs as the
 * server starts reading, so no message comes before it listens: a Worker's socket holds them until `accept()`.
 */
export const serve = (backend: Backend, caller: Caller, accept: Effect.Effect<Socket.WebSocketLike>) =>
  Effect.suspend(() => {
    const connection = backend.connect(caller);
    return Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      const socket = yield* Socket.fromWebSocket(accept, { disableReconnects: true });
      // A socket server with this one connection: the RPC protocol takes its sockets from one.
      const server = SocketServer.SocketServer.of({
        address: NetAddress.unixPathAddress(`friends/${caller.instance}`),
        run: (handler) => handler(socket).pipe(Effect.exit, Effect.andThen(Deferred.succeed(closed, undefined)), Effect.andThen(Effect.never)),
      });
      yield* Layer.build(RpcServer.layer(FriendsApi).pipe(
        Layer.provide(connection.handlers),
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide([RpcSerialization.layerJson, Layer.succeed(SocketServer.SocketServer, server)]),
      ));
      // Until the server goes, or its token runs out: it connects again then, with a new token, which the Worker checks.
      const remaining = caller.expiresAt - (yield* Clock.currentTimeMillis);
      const expired = yield* Effect.raceFirst(Deferred.await(closed).pipe(Effect.as(false)), Effect.sleep(Duration.millis(Math.max(0, remaining))).pipe(Effect.as(true)));
      if (expired) {
        const writer = yield* socket.writer;
        yield* Effect.ignore(writer.write(new Socket.CloseEvent(4001, "The token ran out: connect again with a new one")));
      }
    }).pipe(Effect.scoped, Effect.ensuring(connection.disconnected));
  });
