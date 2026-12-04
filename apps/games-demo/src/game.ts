import { Effect, Match, Schema } from "effect";
import { Action, GameEvent } from "./generated-contract";
import { planSchema } from "./recording-format";

export const Actions = Action.pipe(Schema.toTaggedUnion("_tag"));
export const Events = GameEvent.pipe(Schema.toTaggedUnion("_tag"));

export function makeAction<Tag extends keyof typeof Actions.cases>(
  tag: Tag,
  fields: Omit<(typeof Actions.cases)[NoInfer<Tag>]["Type"], "_tag">,
) {
  return { ...fields, _tag: tag };
}

export const GamePlan = planSchema(Action);
export type GamePlan = typeof GamePlan.Type;

export type GameHandlers = {
  [Tag in GameEvent["_tag"]]?: (
    event: Extract<GameEvent, { readonly _tag: Tag }>,
  ) => Effect.Effect<readonly Action[] | GamePlan>;
};

export function planEvent(handlers: GameHandlers, event: GameEvent) {
  return Match.value(event).pipe(
    Match.discriminators("_tag")(handlers),
    Match.orElse(() => Effect.succeed([])),
    Effect.flatMap((result) => Schema.decodeUnknownEffect(GamePlan)("actions" in result ? result : { actions: result })),
  );
}
