import { Console, Effect, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";

const Score = Schema.Struct({ score: Schema.Int });
// oxlint-disable-next-line effecttsgo/unstable-api-usage -- This starter pins the Effect UI version.
const Message = UiSchema.TaggedEnum({ PointAwarded: {} });

// oxlint-disable-next-line effecttsgo/unstable-api-usage -- This starter pins the Effect UI version.
export const Round = Component.define({
  name: "Round",
  model: Score,
  message: Message,
}).logic({
  init: () => ({ score: 0 }),
  update: {
    PointAwarded: ($) => $.evolve({ score: $.model.score + 1 }),
  },
});

if (import.meta.main) {
  const { model } = Round.update(Round.init({}).model, Message.PointAwarded(), {});
  Effect.runSync(Console.log(`Score: ${model.score}`));
}
