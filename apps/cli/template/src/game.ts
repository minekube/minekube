import * as Minekube from "@minekube/alchemy";
import { fromJava, Paper, PaperServer, toJava } from "@minekube/paper";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Effect } from "effect";
import { Round, RoundMessage, ShowScore } from "./Round.ts";
import { sleep } from "./sleep.ts";

// The server half: Paper events become messages, and Commands call Paper.
// `mk dev` installs this on the dev server and reinstalls it on every save.
// Adventure's text component, named so it does not shadow effect/ui's `Component`.
const Text = Java.type("net.kyori.adventure.text.Component");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");

const RoundGame = Paper.component(Round).make({
  subscriptions: () => [
    // A block that was placed: at MONITOR, once spawn protection and every plugin had their say. A cancelled placement
    // never arrives (`ignoreCancelled` is on by default), so it scores nothing.
    Paper.event("org.bukkit.event.block.BlockPlaceEvent", (event) =>
      RoundMessage.PlacedBlock({ player: fromJava("java.util.UUID", event.getPlayer().getUniqueId()) }), { priority: "MONITOR" }),
  ],
});

const Commands = ShowScore.toLayer(Effect.gen(function* () {
  const { server } = yield* PaperServer;
  return ({ player, score }) =>
    Effect.sync(() => {
      server.getPlayer(toJava("java.util.UUID", player))?.sendActionBar(Text.text(`Score: ${score}`, NamedTextColor.GOLD));
    });
}));

// The game, and next to it the server's sleep (src/sleep.ts).
const program = Effect.gen(function* () {
  const host = yield* ServerHost;
  yield* host.run(Effect.gen(function* () {
    yield* Effect.forkScoped(sleep);
    return yield* Paper.mount(RoundGame, {}).pipe(Effect.provide(Commands));
  }));
});

// The game declares itself, and alchemy.run.ts places it on a server.
export default class Game extends Minekube.Paper.Bundle<Game>()("game", { main: import.meta.url }, program) {}
