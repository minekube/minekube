import { Schemas } from "@minekube/paper-types/schemas";
import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";

// The rules of the game. No Java here, so `bun test` runs them without a server.

/** A player's id in messages: Paper's `Player.getUniqueId()`, as its generated Schema checks it. */
export const PlayerId = Schemas["java.util.UUID"];
export type PlayerId = typeof PlayerId.Type;

export const RoundMessage = UiSchema.TaggedEnum({
  PlacedBlock: { player: PlayerId },
});

/** Shows a player their score. Declared here, implemented with Paper in `game.ts`. */
export class ShowScore extends Command.Service<ShowScore>()("round/ShowScore", {
  args: { player: PlayerId, score: Schema.Int },
}) {}

export const Round = Component.define({
  name: "Round",
  model: Schema.Struct({ scores: Schema.Record(PlayerId, Schema.Int) }),
  message: RoundMessage,
}).logic({
  init: () => ({ scores: {} }),
  update: {
    PlacedBlock: ($, { player }) => {
      const score = ($.model.scores[player] ?? 0) + 1;
      return $.evolve({ scores: { ...$.model.scores, [player]: score } }).run(ShowScore.make({ player, score }));
    },
  },
});
