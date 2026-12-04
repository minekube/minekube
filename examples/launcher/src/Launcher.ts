import { Schemas } from "@minekube/paper/schemas";
import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";

// The rules, with no server in sight: this module imports no Java, so Stories and replays run in Bun.
// Players are what Paper identifies them by, `Player.getUniqueId()`, in its generated data form.
const PlayerId = Schemas["java.util.UUID"];

export const LauncherMessage = UiSchema.TaggedEnum({
  Joined: { player: PlayerId, name: Schema.String },
  ClickedSign: { player: PlayerId, name: Schema.String },
});

/** Places the launch sign next to spawn. */
export class PlaceSign extends Command.Service<PlaceSign>()("launcher/PlaceSign", {}) {}

/** Tells a player how to launch. */
export class Greet extends Command.Service<Greet>()("launcher/Greet", { args: { player: PlayerId } }) {}

/** Throws a player into the air, for their `count`th launch. */
export class Launch extends Command.Service<Launch>()("launcher/Launch", {
  args: { player: PlayerId, count: Schema.Number },
}) {}

export const Launcher = Component.define({
  name: "Launcher",
  model: Schema.Struct({ launches: Schema.Record(PlayerId, Schema.Number) }),
  message: LauncherMessage,
}).logic({
  init: ($) => $.set({ launches: {} }).run(PlaceSign.make()),
  update: {
    Joined: ($, { player }) => $.run(Greet.make({ player })),
    ClickedSign: ($, { player }) => {
      const count = ($.model.launches[player] ?? 0) + 1;
      return $.evolve({ launches: { ...$.model.launches, [player]: count } }).run(Launch.make({ player, count }));
    },
  },
});
