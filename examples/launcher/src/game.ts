import * as Minekube from "@minekube/alchemy";
import { fromJava, Paper, PaperServer, toJava } from "@minekube/paper";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Effect, Layer, Schedule } from "effect";
import { Greet, Launch, Launcher, LauncherMessage, PlaceSign } from "./Launcher.ts";

// The server half: Paper events become Launcher messages, and the Launcher's Commands call Paper.
// Classes are typed from the server jar. No wrapper and no adapter code in between.
const Action = Java.type("org.bukkit.event.block.Action");
const Color = Java.type("org.bukkit.Color");
const Component = Java.type("net.kyori.adventure.text.Component");
const DustOptions = Java.type("org.bukkit.Particle$DustOptions");
const EquipmentSlot = Java.type("org.bukkit.inventory.EquipmentSlot");
const Material = Java.type("org.bukkit.Material");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Particle = Java.type("org.bukkit.Particle");
const Side = Java.type("org.bukkit.block.sign.Side");
const Sign = Java.type("org.bukkit.block.Sign");
const Sound = Java.type("org.bukkit.Sound");
const Tag = Java.type("org.bukkit.Tag");

// Change these and save: the running server picks up the new revision within a tick or two.
const LAUNCH_SPEED = 1.6;
const TRAIL = new DustOptions(Color.fromRGB(0x35efd0), 1.4);

const who = (player: org.bukkit.entity.Player) => ({ player: fromJava("java.util.UUID", player.getUniqueId()), name: player.getName() });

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
});

const Commands = Layer.mergeAll(
  PlaceSign.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return () =>
      Effect.sync(() => {
        const world = server.getWorlds().get(0);
        const spawn = world.getSpawnLocation();
        const block = world.getBlockAt(spawn.getBlockX() + 2, spawn.getBlockY(), spawn.getBlockZ());
        if (!Tag.ALL_SIGNS.isTagged(block.getType())) block.setType(Material.OAK_SIGN);
        const state = block.getState();
        if (!(state instanceof Sign)) return;
        const front = state.getSide(Side.FRONT);
        front.line(1, Component.text("LAUNCH", NamedTextColor.AQUA));
        front.line(2, Component.text("right-click", NamedTextColor.GRAY));
        state.update();
      });
  })),
  Greet.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player }) =>
      Effect.sync(() => {
        server.getPlayer(toJava("java.util.UUID", player))?.sendMessage(Component.text("Right-click the sign to launch.", NamedTextColor.AQUA));
      });
  })),
  Launch.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player: id, count }) => {
      const player = server.getPlayer(toJava("java.util.UUID", id));
      if (player === null) return Effect.void;
      player.setVelocity(player.getVelocity().setY(LAUNCH_SPEED));
      player.playSound(player.getLocation(), Sound.ENTITY_FIREWORK_ROCKET_LAUNCH, 1, 1.2);
      player.sendActionBar(Component.text(`Launch #${count}`, NamedTextColor.AQUA));
      return Effect.sync(() => {
        if (player.isOnline()) player.getWorld().spawnParticle(Particle.DUST, player.getLocation(), 12, 0.25, 0.1, 0.25, 0, TRAIL);
      }).pipe(Effect.repeat({ schedule: Schedule.spaced("50 millis"), times: 20 }));
    };
  })),
);

const program = Effect.gen(function* () {
  const host = yield* ServerHost;
  yield* host.run(Paper.mount(LauncherGame, {}).pipe(Effect.provide(Commands)));
});

/** The launcher, on any Paper server: alchemy.run.ts places it. */
export default class LauncherBundle extends Minekube.Paper.Bundle<LauncherBundle>()("launcher", { main: import.meta.url }, program) {}
