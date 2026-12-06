import { Array, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Friend, PlayerId, PlayerName } from "./FriendsApi.ts";

// The lobby's rules, with no server and no backend in sight: Story tests run them in Bun. Commands call the
// friends backend (`game.ts` binds them to it) and answer with what it said.

export const LobbyMessage = UiSchema.TaggedEnum({
  /** A player joined the server. */
  Joined: { player: PlayerId, name: PlayerName },
  /** A player left the server. */
  Left: { player: PlayerId },
  /** A player typed `/friend add <name>`. */
  AddRequested: { player: PlayerId, name: Schema.String },
  /** A player typed `/friend list`. */
  ListRequested: { player: PlayerId },
  /** The backend knows the player is here; these friends of theirs are online. */
  Greeted: { player: PlayerId, friends: Schema.Array(Friend) },
  /** The backend made `friend` the player's friend. */
  Added: { player: PlayerId, friend: Friend },
  /** The player's friends, as the backend has them. */
  Listed: { player: PlayerId, friends: Schema.Array(Friend) },
  /** The backend could not do what the player asked. */
  Failed: { player: PlayerId, reason: Schema.String },
});

/** Tells the backend the player is on this server; answers `Greeted` or `Failed`. */
export class Announce extends Command.Service<Announce>()("friends/Announce", {
  args: { player: PlayerId, name: PlayerName },
  success: LobbyMessage,
}) {}

/** Tells the backend the player left this server. */
export class Leave extends Command.Service<Leave>()("friends/Leave", {
  args: { player: PlayerId },
}) {}

/** Asks the backend to make `name` the player's friend; answers `Added` or `Failed`. */
export class AddFriend extends Command.Service<AddFriend>()("friends/AddFriend", {
  args: { player: PlayerId, name: Schema.String },
  success: LobbyMessage,
}) {}

/** Asks the backend for the player's friends; answers `Listed` or `Failed`. */
export class ListFriends extends Command.Service<ListFriends>()("friends/ListFriends", {
  args: { player: PlayerId },
  success: LobbyMessage,
}) {}

/** Shows the player some lines in the chat. */
export class Tell extends Command.Service<Tell>()("friends/Tell", {
  args: { player: PlayerId, lines: Schema.Array(Schema.String) },
}) {}

/** One friend as a line of the chat: their name, and where they play while online. */
export const describe = (friend: Friend) => {
  if (friend.online === undefined) return `${friend.name}, offline`;
  return friend.online.stage === undefined ? `${friend.name}, online` : `${friend.name}, online in ${friend.online.stage}`;
};

export const Lobby = Component.define({
  name: "Lobby",
  model: Schema.Struct({
    /** Players on this server now. */
    here: Schema.Int,
  }),
  message: LobbyMessage,
}).logic({
  init: () => ({ here: 0 }),
  update: {
    Joined: ($, { player, name }) => $.evolve({ here: $.model.here + 1 }).run(Announce.make({ player, name })),
    Left: ($, { player }) => $.evolve({ here: Math.max(0, $.model.here - 1) }).run(Leave.make({ player })),
    AddRequested: ($, { player, name }) => $.run(AddFriend.make({ player, name })),
    ListRequested: ($, { player }) => $.run(ListFriends.make({ player })),
    Greeted: ($, { player, friends }) =>
      Array.isReadonlyArrayNonEmpty(friends) ? $.run(Tell.make({ player, lines: ["Friends online:", ...Array.map(friends, describe)] })) : $,
    Added: ($, { player, friend }) => $.run(Tell.make({ player, lines: [`${friend.name} is your friend now.`, describe(friend)] })),
    Listed: ($, { player, friends }) =>
      $.run(Tell.make({
        player,
        lines: Array.isReadonlyArrayNonEmpty(friends) ? ["Your friends:", ...Array.map(friends, describe)] : ["No friends yet: /friend add <name>"],
      })),
    Failed: ($, { player, reason }) => $.run(Tell.make({ player, lines: [`Friends: ${reason}`] })),
  },
});
