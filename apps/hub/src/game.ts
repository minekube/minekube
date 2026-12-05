import { fromJava, Game, Minecraft, Paper, toJava } from "@minekube/games";
import { Effect, Layer } from "effect";
import { View } from "effect/ui";
import { Hub, HubMessage, Prepare, Welcome } from "./Hub.ts";

// The hub's server half: Paper events become Hub messages, and the Hub's Commands call Paper. The hub is a
// Minekube network like any other, this bundle on a stock Paper server with the runtime (infra/src/Hub.ts).
const ClickEvent = Java.type("net.kyori.adventure.text.event.ClickEvent");
const Component = Java.type("net.kyori.adventure.text.Component");
const Difficulty = Java.type("org.bukkit.Difficulty");
const GameMode = Java.type("org.bukkit.GameMode");
const GameRules = Java.type("org.bukkit.GameRules");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Title = Java.type("net.kyori.adventure.title.Title");

const repository = "https://github.com/minekube/minekube";

const HubGame = Minecraft.component(Hub).make({
  subscriptions: () => [
    Game.event("org.bukkit.event.player.PlayerJoinEvent", (event) => {
      const player = event.getPlayer();
      return HubMessage.Joined({
        player: fromJava("java.util.UUID", player.getUniqueId()),
        name: player.getName(),
        returning: player.hasPlayedBefore(),
      });
    }),
  ],
  view: () => View.text(""),
});

const Commands = Layer.mergeAll(
  Prepare.toLayer(Effect.gen(function* () {
    const { server } = yield* Paper;
    return () =>
      Effect.sync(() => {
        const world = server.getWorlds().get(0);
        world.setGameRule(GameRules.ADVANCE_TIME, false);
        world.setGameRule(GameRules.ADVANCE_WEATHER, false);
        world.setGameRule(GameRules.SPAWN_MOBS, false);
        world.setGameRule(GameRules.FALL_DAMAGE, false);
        world.setGameRule(GameRules.PVP, false);
        world.setDifficulty(Difficulty.PEACEFUL);
        world.setStorm(false);
        world.setTime(6000);
      });
  })),
  Welcome.toLayer(Effect.gen(function* () {
    const { server } = yield* Paper;
    return ({ player: id, name, returning }) =>
      Effect.sync(() => {
        const player = server.getPlayer(toJava("java.util.UUID", id));
        if (player === null) return;
        player.setGameMode(GameMode.ADVENTURE);
        player.teleport(player.getWorld().getSpawnLocation().add(0.5, 0, 0.5));
        player.showTitle(Title.title(Component.text("Minekube", NamedTextColor.AQUA), Component.text("hub", NamedTextColor.GRAY)));
        player.sendMessage(Component.text(returning ? `Welcome back, ${name}.` : `Welcome to Minekube, ${name}.`, NamedTextColor.AQUA));
        player.sendMessage(Component.text(
          "This hub is a Minekube network: a stock Paper server running an Effect bundle, reached through a relay.",
          NamedTextColor.GRAY,
        ));
        player.sendMessage(
          Component.text("Build your own: ", NamedTextColor.GRAY)
            .append(Component.text(repository, NamedTextColor.AQUA).clickEvent(ClickEvent.openUrl(repository))),
        );
      });
  })),
);

export default Game.make(Game.mount(HubGame, {}).pipe(Effect.provide(Commands)));
