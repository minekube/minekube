# Game structure

A game is a project folder; its name is the game id on the server. The game has two halves, the same split Effect UI uses for `Html.component(logic)`:

| File | Holds | Imports Java | Runs in |
|---|---|---|---|
| `src/<Name>.ts` | the rules: `Component.define(...).logic(...)` and the Command declarations | no | Bun (Stories, replays) and the server |
| `src/game.ts` | the server half: events to messages, Command implementations, `export default Paper.make(...)` | yes | the server |
| `src/sleep.ts` | stops the server's managed instance once it has been empty for 10 minutes (`sleepWhenEmpty`, see [instances](instances.md#sleep-when-empty)) | no | the server |
| `src/<Name>.test.ts` | Stories and replays | no | Bun |
| `recordings/*.ndjson` | real sessions from the server | | replayed by the tests |

## The rules

```ts
import { Schemas } from "@minekube/paper-types/schemas";
import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";

const PlayerId = Schemas["java.util.UUID"]; // generated from Paper: Player.getUniqueId()

export const LauncherMessage = UiSchema.TaggedEnum({
  Joined: { player: PlayerId, name: Schema.String },
  ClickedSign: { player: PlayerId, name: Schema.String },
});

// A Command.Service without `success` is silent: its body returns nothing to `update`.
export class PlaceSign extends Command.Service<PlaceSign>()("launcher/PlaceSign", {}) {}
export class Greet extends Command.Service<Greet>()("launcher/Greet", { args: { player: PlayerId } }) {}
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
```

- Name messages after what happened in the game (`ClickedSign`), not after the Paper event.
- Messages, the Model, and Command args are data with Schemas: they are recorded, replayed, and shown in the devtools. Never put a Java object in them; convert at the edge with `fromJava` / `toJava`.
- Want a Command's result back in `update`? Declare `success: SomeMessage` and return that message from its body.

## The server half

```ts
import { fromJava, Paper, PaperServer, toJava } from "@minekube/paper";
import { Effect, Layer } from "effect";
import { View } from "effect/ui";
import { Launch, Launcher, LauncherMessage /* … */ } from "./Launcher.ts";

const Action = Java.type("org.bukkit.event.block.Action");
const EquipmentSlot = Java.type("org.bukkit.inventory.EquipmentSlot");
const Tag = Java.type("org.bukkit.Tag");

const who = (player: org.bukkit.entity.Player) =>
  ({ player: fromJava("java.util.UUID", player.getUniqueId()), name: player.getName() });

const LauncherGame = Paper.component(Launcher).make({
  subscriptions: () => [
    Paper.event("org.bukkit.event.player.PlayerJoinEvent", (event) => LauncherMessage.Joined(who(event.getPlayer()))),
    Paper.event("org.bukkit.event.player.PlayerInteractEvent", (event) => {
      const block = event.getClickedBlock();
      if (event.getAction() !== Action.RIGHT_CLICK_BLOCK || event.getHand() !== EquipmentSlot.HAND) return undefined;
      if (block === null || !Tag.ALL_SIGNS.isTagged(block.getType())) return undefined;
      return LauncherMessage.ClickedSign(who(event.getPlayer()));
    }, { cancel: true }),
  ],
  view: () => View.text(""),
});

const Commands = Layer.mergeAll(
  Launch.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player: id, count }) => {
      const player = server.getPlayer(toJava("java.util.UUID", id));
      if (player === null) return Effect.void; // left since the click
      player.setVelocity(player.getVelocity().setY(1.6));
      return Effect.void;
    };
  })),
  // PlaceSign.toLayer(...), Greet.toLayer(...)
);

export default Paper.make(Paper.mount(LauncherGame, {}).pipe(Effect.provide(Commands)));
```

## Events

`Paper.event(eventClass, toMessage, options)` is a `Subscription.direct`:

- `toMessage` runs synchronously inside Paper's dispatch, on the server thread. Return a message, or `undefined` to ignore the event. Declared in `subscriptions`, it closes over the latest Model.
- The message's `update` runs right away, and its Commands run until their first wait, all before Paper continues. So a Command can still change the event's outcome in the same tick.
- `cancel: true` cancels the event whenever it becomes a message. Other options: `priority` (`"LOWEST"` to `"MONITOR"`), `ignoreCancelled`, and `key` to subscribe to one event class twice.
- The event class is its binary Java name, checked against `JavaEvents`.

## Commands

`Paper.command(name, (sender, args) => message, { description, usage, aliases, suggest })` makes `/<name>` one of the server's own commands while the subscription lives, and `/<game id>:<name>` too. Players see it in their command list and get `suggest(sender, args)` as they type, the last argument partly typed; the console and RCON can run it. `sender` is the player, the console, or RCON (`sender instanceof Player` tells them apart); return `undefined` to ignore a run. Like an event, the message is handled on the server thread before the command returns. Use it rather than reading chat for `/...` in `PlayerCommandPreprocessEvent`: that command would be unknown to the client. Paper's Brigadier API (`Commands`, `LifecycleEvents.COMMANDS`) is closed to games: Paper takes its handlers only while a plugin starts, and a game loads later and on every save. So arguments arrive as words, and the game reads them itself.

`Paper.on(eventClass, handler)` is the low-level form for programs that are not components (handler is an Effect, run synchronously). Prefer components: only they are recorded and replayable.

## Lifetime

- `Paper.make(program)` runs the program once per revision, until the revision stops. `Paper.mount` keeps a component mounted until then.
- On a reload, the old revision's component unmounts, its Subscriptions, Commands, and Layers close, its recording ends, and only then does the new revision start, with a fresh Model from `init`. World changes (blocks, entities) persist, so make `init` idempotent (place the sign only if it isn't there).
- A Command that runs over time (a particle trail with `Effect.repeat`) is interrupted when the revision stops.

## Failures

- A bug in the game (a defect in `update`, a Command, or a Subscription, such as a Java exception) fails the component. `Paper.mount` then starts the game over from `init`, as on a reload, and reports it. A game that fails more than 3 times in a minute stays off until its next revision. Its instance path in recordings and the devtools is `/Minekube/<Name>[<restart>]`.
- Every child component is a failure boundary of its own: when it fails, it shows its `fallback` and the parent hears of it through `onFailure`, while the rest of the game keeps running. Give per-player or per-arena state its own child, so one player's bug does not restart everyone's round. Restart a failed child by changing its key.
- Expected failures are not bugs: a checked Java exception through `Jvm.attempt` is a typed failure. Handle it inside the Command with `Effect.catch`. When the rules must react, declare a Schema `error` on the Command, map the Java exception to it, and turn it into a message with `match`.
