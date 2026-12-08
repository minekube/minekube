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

/** A player's id in messages: Paper's `Player.getUniqueId()`, as its generated Schema checks it. */
export const PlayerId = Schemas["java.util.UUID"];
/** Its type, for signatures in `game.ts` and the tests. */
export type PlayerId = typeof PlayerId.Type;

export const LauncherMessage = UiSchema.TaggedEnum({
  Joined: { player: PlayerId, name: Schema.String },
  ClickedSign: { player: PlayerId, name: Schema.String },
  ResetRequested: {},
});

// A Command.Service without `success` is silent: its body returns nothing to `update`.
export class PlaceSign extends Command.Service<PlaceSign>()("launcher/PlaceSign", {}) {}
export class Greet extends Command.Service<Greet>()("launcher/Greet", { args: { player: PlayerId } }) {}
export class Launch extends Command.Service<Launch>()("launcher/Launch", {
  args: { player: PlayerId, count: Schema.Number },
}) {}

/** How many launches a player gets. A decision, so it lives here, next to the rules that use it. */
export const MAX_LAUNCHES = 10;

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
      // Ignoring a message: return `$` as it is. No change, no Command, nothing recorded but the message.
      if (count > MAX_LAUNCHES) return $;
      return $.evolve({ launches: { ...$.model.launches, [player]: count } }).run(Launch.make({ player, count }));
    },
    ResetRequested: ($) => $.set({ launches: {} }),
  },
});
```

- Name messages after what happened in the game (`ClickedSign`), not after the Paper event.
- Messages, the Model, and Command args are data with Schemas: they are recorded, replayed, and shown in the devtools. Never put a Java object in them; convert at the edge with `fromJava` / `toJava`.
- `$` is the step: `$.set(model)` replaces the Model, `$.evolve(fields)` changes some fields, `.run(command)` issues a Command, and `return $` leaves everything as it was. Not `$.evolve({})`.
- Want a Command's result back in `update`? Declare `success: SomeMessage` and return that message from its body.

## The server half

```ts
import { fromJava, Paper, PaperServer, toJava } from "@minekube/paper";
import { Effect, Layer } from "effect";
import { Launch, Launcher, LauncherMessage /* … */ } from "./Launcher.ts";

const Action = Java.type("org.bukkit.event.block.Action");
const EquipmentSlot = Java.type("org.bukkit.inventory.EquipmentSlot");
const Tag = Java.type("org.bukkit.Tag");
// Adventure's text component, named so it does not shadow effect/ui's `Component`.
const Text = Java.type("net.kyori.adventure.text.Component");

const who = (player: org.bukkit.entity.Player) =>
  ({ player: fromJava("java.util.UUID", player.getUniqueId()), name: player.getName() });

const LauncherGame = Paper.component(Launcher).make({
  // Everything that becomes a message: Paper's events, the game's commands, timers.
  subscriptions: () => [
    Paper.event("org.bukkit.event.player.PlayerJoinEvent", (event) => LauncherMessage.Joined(who(event.getPlayer()))),
    Paper.event("org.bukkit.event.player.PlayerInteractEvent", (event) => {
      const block = event.getClickedBlock();
      if (event.getAction() !== Action.RIGHT_CLICK_BLOCK || event.getHand() !== EquipmentSlot.HAND) return undefined;
      if (block === null || !Tag.ALL_SIGNS.isTagged(block.getType())) return undefined;
      return LauncherMessage.ClickedSign(who(event.getPlayer()));
    }, { cancel: true }),
    // An admin's command: players without `launcher.admin` (operators have it) neither see nor run it.
    Paper.command("launches", (_sender, args) => (args[0] === "reset" ? LauncherMessage.ResetRequested() : undefined), {
      description: "Clears every player's launches",
      usage: "/launches reset",
      permission: "launcher.admin",
      suggest: (_sender, args) => (args.length <= 1 ? ["reset"] : []),
    }),
  ],
});

const Commands = Layer.mergeAll(
  Launch.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player: id, count }) => {
      const player = server.getPlayer(toJava("java.util.UUID", id));
      if (player === null) return Effect.void; // left since the click
      player.setVelocity(player.getVelocity().setY(1.6));
      player.sendActionBar(Text.text(`Launch #${count}`));
      return Effect.void;
    };
  })),
  // PlaceSign.toLayer(...), Greet.toLayer(...)
);

export default Paper.make(Paper.mount(LauncherGame, {}).pipe(Effect.provide(Commands)));
```

A game draws nothing, so `make` takes no `view`.

## Decisions belong to the rules

`game.ts` reads the world and calls Paper; it decides nothing. An area, a distance, a threshold, who wins: each is a pure function or constant in the rules module, so `bun test` checks it, and `game.ts` imports it instead of computing it again.

```ts
// src/Hill.ts, the rules: no Java.
export interface Position { readonly x: number; readonly y: number; readonly z: number }

export const hill = { center: { x: 0.5, y: 64, z: 0.5 }, radius: 3.5 } as const;

/** Whether a player at `at` stands on the hill: within its radius, at most a block above or below its top. */
export const onHill = (at: Position) =>
  (at.x - hill.center.x) ** 2 + (at.z - hill.center.z) ** 2 <= hill.radius ** 2 && Math.abs(at.y - hill.center.y) < 2;
```

```ts
// src/game.ts: reads the position, asks the rules, and sends a message only when the answer changes.
subscriptions: ({ model }) => [
  Paper.event("org.bukkit.event.player.PlayerMoveEvent", (event) => {
    const player = fromJava("java.util.UUID", event.getPlayer().getUniqueId());
    const to = event.getTo();
    const standing = onHill({ x: to.getX(), y: to.getY(), z: to.getZ() });
    if (standing === model.onHill.includes(player)) return undefined;
    return standing ? HillMessage.Entered({ player }) : HillMessage.Left({ player });
  }, { priority: "MONITOR" }),
],
```

Building the hill places blocks with the same `hill`. Test `onHill` in Bun at its edges (the radius, a block above, a block below) like any other rule.

## Timers and countdowns

Time is Effect's `Schedule`. A timer is a Subscription to `Stream.fromSchedule(...)` that `subscriptions` returns only while the Model needs it: when the Model stops asking, the Subscription stops, and nothing ticks, is sent or is recorded while the game waits. Put a timer that needs no Java in the rules' own `subscriptions`, so Stories see it.

```ts
import { Schedule, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";

export const CountdownMessage = UiSchema.TaggedEnum({ StartRequested: {}, Ticked: {} });
export class Announce extends Command.Service<Announce>()("countdown/Announce", { args: { text: Schema.String } }) {}

export const Countdown = Component.define({
  name: "Countdown",
  model: Schema.Struct({ remaining: Schema.Int }),
  message: CountdownMessage,
}).logic({
  init: () => ({ remaining: 0 }),
  update: {
    // Already counting: ignore it.
    StartRequested: ($) => ($.model.remaining > 0 ? $ : $.set({ remaining: 10 }).run(Announce.make({ text: "10" }))),
    Ticked: ($) => {
      const remaining = $.model.remaining - 1;
      return $.set({ remaining }).run(Announce.make({ text: remaining === 0 ? "Go!" : `${remaining}` }));
    },
  },
  // A tick a second while counting down; at 0 the Model stops asking and the timer stops with it.
  subscriptions: ({ model }) => [
    model.remaining > 0 &&
    Subscription.make("countdown", Stream.fromSchedule(Schedule.spaced("1 second")).pipe(Stream.as(CountdownMessage.Ticked()))),
  ],
});
```

- Never subscribe to a timer that always runs (`Subscription.make("tick", Stream.tick(...))` with a check in `update`): each tick is a message, recorded with the Model, every second of every day.
- A timer that needs the world (who stands where) maps each tick in the server half's `subscriptions`, with `Stream.mapEffect` over `PaperServer`, under the same condition.
- Other shapes: `Schedule.recurs(n)` for a fixed number of ticks, `Schedule.spaced` for a steady beat, `Effect.sleep` or `Effect.repeat` inside a Command for something that runs over time (a particle trail), interrupted when the revision stops.
- The runtime's timers run on server ticks (50 ms), on the server thread, so Effect's Clock, `Schedule` and `Effect.sleep` all work as they do in Bun.

## Events

`Paper.event(eventClass, toMessage, options)` is a `Subscription.direct`:

- `toMessage` runs synchronously inside Paper's dispatch, on the server thread. Return a message, or `undefined` to ignore the event. Declared in `subscriptions`, it closes over the latest Model.
- The message's `update` runs right away, and its Commands run until their first wait, all before Paper continues. So a Command can still change the event's outcome in the same tick.
- A cancelled event does not arrive: `ignoreCancelled` is `true` unless you set it to `false`. Spawn protection, another plugin or an earlier listener may have cancelled it.
- To observe that something happened (a block placed, a player moved), listen at `priority: "MONITOR"`: by then every other listener had its say, spawn protection included. To decide the outcome, listen earlier and use `cancel: true`, which cancels the event whenever it becomes a message.
- Other options: `priority` (`"LOWEST"` to `"MONITOR"`, `"NORMAL"` by default) and `key` to subscribe to one event class twice.
- The event class is its binary Java name, checked against `JavaEvents`.

## Commands

`Paper.command(name, (sender, args) => message, { description, usage, aliases, suggest, permission })` makes `/<name>` one of the server's own commands while the subscription lives, and `/<game id>:<name>` too. Declare it in `subscriptions`, as in [the server half](#the-server-half). Players see it in their command list and get `suggest(sender, args)` as they type, the last argument partly typed; the console and RCON can run it. `sender` is the player, the console, or RCON (`sender instanceof Player` tells them apart); return `undefined` to ignore a run. Like an event, the message is handled on the server thread before the command returns.

- `permission: "launcher.admin"`: a player without it does not see the command and is refused, before `toMessage` runs. Operators, the console and RCON have it, and a permissions plugin (LuckPerms) can grant or take it. Without `permission`, every player may run the command: give every admin command one.
- Use it rather than reading chat for `/...` in `PlayerCommandPreprocessEvent`: that command would be unknown to the client.
- Paper's Brigadier API (`Commands`, `LifecycleEvents.COMMANDS`) is closed to games: Paper takes its handlers only while a plugin starts, and a game loads later and on every save. So arguments arrive as words, and the game reads them itself.

`Paper.on(eventClass, handler)` is the low-level form for programs that are not components (handler is an Effect, run synchronously). Prefer components: only they are recorded and replayable.

## Lifetime

- `Paper.make(program)` runs the program once per revision, until the revision stops. `Paper.mount` keeps a component mounted until then.
- On a reload, the old revision's component unmounts, its Subscriptions, Commands, and Layers close, its recording ends, and only then does the new revision start, with a fresh Model from `init`. World changes (blocks, entities) persist, so make `init` idempotent (place the sign only if it isn't there).
- A Command that runs over time (a particle trail with `Effect.repeat`) is interrupted when the revision stops.
- Things the game creates in the world for as long as it runs (a boss bar, a team, an entity) are `Effect.acquireRelease` in the revision's `Scope`, so a reload removes them.

## What survives

| When | The world (blocks, entities, the server's files) | The Model | The recording |
|---|---|---|---|
| A save (a new revision) | stays | starts again from `init` | a new file |
| A failure, and the restart after it | stays | starts again from `init` | the same file, the next instance (`[1]`) |
| A managed instance that sleeps and wakes | stays (its volume) | starts again from `init` | a new file |
| The dev server restarts | stays | starts again from `init` | a new file |

So scores, rounds and timers in the Model last until the next save. What must outlive them goes into the world, a file in `plugin.getDataFolder()` (through `Jvm`), or a backend of yours, and `init` reads it back. Carrying the Model over a swap is not part of the platform yet.

## Failures

- A bug in the game (a defect in `update`, a Command, or a Subscription, such as a Java exception) fails the component. `Paper.mount` then starts the game over from `init`, as on a reload, and reports it. A game that fails more than 3 times in a minute stays off until its next revision. Its instance path in recordings and the devtools is `/Minekube/<Name>[<restart>]`.
- Every child component is a failure boundary of its own: when it fails, it shows its `fallback` and the parent hears of it through `onFailure`, while the rest of the game keeps running. Give per-player or per-arena state its own child, so one player's bug does not restart everyone's round. Restart a failed child by changing its key.
- Expected failures are not bugs: a checked Java exception through `Jvm.attempt` is a typed failure. Handle it inside the Command with `Effect.catch`. When the rules must react, declare a Schema `error` on the Command, map the Java exception to it, and turn it into a message with `match`.
