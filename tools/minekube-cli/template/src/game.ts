import { Game, Minecraft, Paper } from "@minekube/games";
import { fromJava, toJava } from "@minekube/paper/schemas";
import { Effect } from "effect";
import { View } from "effect/ui";
import { Round, RoundMessage, ShowScore } from "./Round.ts";

// The server half: Paper events become messages, and Commands call Paper.
// `mk dev .` installs this on the dev server and reinstalls it on every save.
const Component = Java.type("net.kyori.adventure.text.Component");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");

const RoundGame = Minecraft.component(Round).make({
  subscriptions: () => [
    Game.event("org.bukkit.event.block.BlockPlaceEvent", (event) =>
      RoundMessage.PlacedBlock({ player: fromJava("java.util.UUID", event.getPlayer().getUniqueId()) })),
  ],
  view: () => View.text(""),
});

const Commands = ShowScore.toLayer(Effect.gen(function* () {
  const { server } = yield* Paper;
  return ({ player, score }) =>
    Effect.sync(() => {
      server.getPlayer(toJava("java.util.UUID", player))?.sendActionBar(Component.text(`Score: ${score}`, NamedTextColor.GOLD));
    });
}));

export default Game.make(Game.mount(RoundGame, {}).pipe(Effect.provide(Commands)));
