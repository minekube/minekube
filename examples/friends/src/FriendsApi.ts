/**
 * What a lobby server and the friends backend say to each other: an Effect RPC group over one WebSocket per server.
 * The backend (the Durable Object behind the Worker) serves it, the lobby bundle calls it. Platform-free: both sides
 * import it, and a change breaks the type check on both.
 *
 * Who calls is not in any payload: the Worker learns the server from its instance token, so a server can speak only
 * for itself. What it says about its players the backend believes: a member server vouches for the players on it, as
 * it alone knows who joined it (in online mode, as Mojang checked them). `Add` and `List` are for players it said
 * joined it, and a name stays with the player who has it until that player joins under another. That is no guard
 * against a dishonest member: it can say any player joined it, and then act for them or rename them.
 */
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/**
 * A player, as Minecraft identifies them: `Player.getUniqueId()`. The same Schema as Paper's generated one
 * (`Schemas["java.util.UUID"]` of `@minekube/paper-types`), so the bundle passes its ids as they are, and the Worker
 * needs none of Paper's types.
 */
export const PlayerId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("java.util.UUID"));
export type PlayerId = typeof PlayerId.Type;

/** A player's name, as Minecraft allows it. */
export const PlayerName = Schema.String.check(Schema.isPattern(/^\w{1,16}$/u));

/** A friend in a player's list: where they are now, if online. */
export const Friend = Schema.Struct({
  name: Schema.String,
  /** The server they play on (its instance id), and its `stage` label, while they are online. */
  online: Schema.optionalKey(Schema.Struct({ server: Schema.String, stage: Schema.optionalKey(Schema.String) })),
});
export type Friend = typeof Friend.Type;

/** `player` is not on the calling server: a server speaks only for the players on it. */
export class NotHere extends Schema.TaggedError<NotHere, { readonly brand: unique symbol }>()("NotHere", { player: PlayerId }) {}

/** No player of the name `asked` ever joined a server of the network. */
export class UnknownPlayer extends Schema.TaggedError<UnknownPlayer, { readonly brand: unique symbol }>()("UnknownPlayer", { asked: Schema.String }) {}

export class FriendsApi extends RpcGroup.make(
  /** A player joined the calling server: they are online there now, and their friends there hear it. */
  Rpc.make("Joined", { payload: { player: PlayerId, name: PlayerName }, success: Schema.Array(Friend) }),
  /** A player left the calling server. */
  Rpc.make("Left", { payload: { player: PlayerId } }),
  /** Makes `name` a friend of `player`, both ways; `player` plays on the calling server. */
  Rpc.make("Add", { payload: { player: PlayerId, name: PlayerName }, success: Friend, error: Schema.Union([UnknownPlayer, NotHere]) }),
  /** A player's friends, online ones with their server; `player` plays on the calling server. */
  Rpc.make("List", { payload: { player: PlayerId }, success: Schema.Array(Friend), error: NotHere }),
) {}
