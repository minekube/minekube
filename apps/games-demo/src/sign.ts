import { Effect, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Actions, Events, makeAction, type GameHandlers } from "./game";

const playerJoined = Events.cases["player.joined"];
const blockInteracted = Events.cases["block.interacted"];
const joined = playerJoined.fields._tag.literal;
const interacted = blockInteracted.fields._tag.literal;
const SignMessage = Schema.Union([playerJoined, blockInteracted]);
const SignOutcome = UiSchema.TaggedEnum({ ActionsPlanned: { actions: Schema.Array(Actions) } });

const SignGame = Component.define({
  name: "SignGame",
  model: Schema.Null,
  message: SignMessage,
  events: SignOutcome,
}).logic({
  init: () => null,
  update: {
    [joined]: ($, { player }) => $.emit(SignOutcome.ActionsPlanned({
      actions: [makeAction("chat.send", {
        player,
        text: "Welcome to Minekube Games. Right-click a sign to launch!",
      })],
    })),
    [interacted]: ($, { player, block, position }) => {
      if (!block.endsWith("_sign")) return $.model;
      const destination = { ...position, y: position.y + 5 };
      return $.emit(SignOutcome.ActionsPlanned({
        actions: [
          makeAction("player.teleport", { player, to: destination }),
          makeAction("particle.dust", {
            at: { ...destination, y: destination.y + 1 },
            color: 0x35efd0,
            count: 40,
            spread: 0.55,
          }),
        ],
      }));
    },
  },
});

const signActions = (message: typeof SignMessage.Type) =>
  Effect.sync(() => SignGame.update(null, message, {}).events.flatMap((event) => event.actions));

export const sign = {
  [joined]: signActions,
  [interacted]: signActions,
  "command.invoked": ({ player, args }) => Effect.succeed([
    makeAction("chat.send", {
      player,
      text: args.length === 2 && args[0]?.toLowerCase() === "survival" && args[1]?.toLowerCase() === "settings"
        ? "Survival settings are unavailable in this demo."
        : "Usage: /game survival settings",
    }),
  ]),
} satisfies GameHandlers;
