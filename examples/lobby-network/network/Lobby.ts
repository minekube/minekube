import { Schemas } from "@minekube/velocity/schemas";
import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";

// The network's rules, with no proxy in sight: this module imports no Java, so Stories and replays run in
// Bun. Players are what Velocity identifies them by, `Player.getUniqueId()`, in its generated data form.
const PlayerId = Schemas["java.util.UUID"];

export const LobbyMessage = UiSchema.TaggedEnum({
  /** A player ran `/lobby` while on `from` (null between servers). */
  AskedForLobby: { player: PlayerId, from: Schema.NullOr(Schema.String) },
  /** A backend kicked a player who was playing on it; the proxy sends them to the lobby. */
  Kicked: { player: PlayerId, from: Schema.String, reason: Schema.String },
  /** How a connection to `server` ended. */
  Connected: { player: PlayerId, server: Schema.String, ok: Schema.Boolean },
});

/** Moves a player to `server`. */
export class Connect extends Command.Service<Connect>()("lobby-network/Connect", {
  args: { player: PlayerId, server: Schema.String },
  success: LobbyMessage,
}) {}

/** Shows a player a line in chat. */
export class Tell extends Command.Service<Tell>()("lobby-network/Tell", { args: { player: PlayerId, text: Schema.String } }) {}

export const Lobby = Component.define({
  name: "Lobby",
  model: Schema.Struct({
    /** The server players fall back to: `/lobby` and every kick lead there. */
    lobby: Schema.String,
    kicks: Schema.Record(PlayerId, Schema.Int),
  }),
  message: LobbyMessage,
}).logic({
  init: ($) => $.set({ lobby: "lobby", kicks: {} }),
  update: {
    AskedForLobby: ($, { player, from }) =>
      from === $.model.lobby
        ? $.run(Tell.make({ player, text: "You are already in the lobby." }))
        : $.run(Tell.make({ player, text: "Sending you to the lobby." }), Connect.make({ player, server: $.model.lobby })),
    Kicked: ($, { player, from, reason }) => {
      const kicks = ($.model.kicks[player] ?? 0) + 1;
      return $.evolve({ kicks: { ...$.model.kicks, [player]: kicks } })
        .run(Tell.make({ player, text: `${from} kicked you (${reason}). You are back in the lobby.` }));
    },
    Connected: ($, { player, server, ok }) => ok ? $.model : $.run(Tell.make({ player, text: `${server} is not reachable right now.` })),
  },
});
