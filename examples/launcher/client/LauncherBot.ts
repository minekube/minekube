import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";

// A player for the launcher's end-to-end test, as rules with no client in sight: find the sign,
// walk to it, right-click it, and note how high the launch carried the player. `bot.ts` plays it.
const Position = Schema.Struct({ x: Schema.Int, y: Schema.Int, z: Schema.Int });

export const BotMessage = UiSchema.TaggedEnum({
  FoundSign: { sign: Position },
  Arrived: {},
  Launched: { rise: Schema.Number },
});

/** Waits until the player is in a world, then finds the nearest sign. */
export class FindSign extends Command.Service<FindSign>()("launcher-bot/FindSign", { success: BotMessage }) {}

/** Walks the player up to `sign`, facing it. */
export class WalkTo extends Command.Service<WalkTo>()("launcher-bot/WalkTo", { args: { sign: Position }, success: BotMessage }) {}

/** Right-clicks `sign` and measures the rise over the next two seconds. */
export class ClickSign extends Command.Service<ClickSign>()("launcher-bot/ClickSign", { args: { sign: Position }, success: BotMessage }) {}

export const LauncherBot = Component.define({
  name: "LauncherBot",
  model: Schema.Struct({ sign: Schema.NullOr(Position), rise: Schema.NullOr(Schema.Number) }),
  message: BotMessage,
}).logic({
  init: ($) => $.set({ sign: null, rise: null }).run(FindSign.make()),
  update: {
    FoundSign: ($, { sign }) => $.evolve({ sign }).run(WalkTo.make({ sign })),
    Arrived: ($) => ($.model.sign === null ? $.model : $.run(ClickSign.make({ sign: $.model.sign }))),
    Launched: ($, { rise }) => $.evolve({ rise }),
  },
});
