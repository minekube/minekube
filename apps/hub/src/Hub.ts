import { Schemas } from "@minekube/paper/schemas";
import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";

// The hub's rules, with no server in sight: this module imports no Java, so Stories and replays run in Bun.
// Players are what Paper identifies them by, `Player.getUniqueId()`, in its generated data form.
const PlayerId = Schemas["java.util.UUID"];

export const HubMessage = UiSchema.TaggedEnum({
  /** A player joined; `returning` when the server has seen them before. */
  Joined: { player: PlayerId, name: Schema.String, returning: Schema.Boolean },
});

/** Makes the world a calm place to arrive in: always day, clear sky, no mobs, no harm. */
export class Prepare extends Command.Service<Prepare>()("hub/Prepare", {}) {}

/** Brings a player to spawn and tells them where they are. */
export class Welcome extends Command.Service<Welcome>()("hub/Welcome", {
  args: { player: PlayerId, name: Schema.String, returning: Schema.Boolean },
}) {}

export const Hub = Component.define({
  name: "Hub",
  model: Schema.Struct({
    /** Players welcomed since the hub started. */
    welcomed: Schema.Int,
  }),
  message: HubMessage,
}).logic({
  init: ($) => $.set({ welcomed: 0 }).run(Prepare.make()),
  update: {
    Joined: ($, { player, name, returning }) =>
      $.evolve({ welcomed: $.model.welcomed + 1 }).run(Welcome.make({ player, name, returning })),
  },
});
