import { Game, Paper } from "@minekube/games";
import { Effect, Schedule } from "effect";

// Paper classes, typed from the server jar. No wrapper and no adapter code in between.
const Action = Java.type("org.bukkit.event.block.Action");
const Color = Java.type("org.bukkit.Color");
const Component = Java.type("net.kyori.adventure.text.Component");
const DustOptions = Java.type("org.bukkit.Particle$DustOptions");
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

const trail = (player: org.bukkit.entity.Player) =>
  Effect.sync(() => {
    player.getWorld().spawnParticle(Particle.DUST, player.getLocation(), 12, 0.25, 0.1, 0.25, 0, TRAIL);
  }).pipe(Effect.repeat({ schedule: Schedule.spaced("50 millis"), times: 20 }));

/** A sign two blocks east of spawn, so there is something to click right after joining. */
const placeLaunchSign = Effect.gen(function* () {
  const { server } = yield* Paper;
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

export default Game.make(Effect.gen(function* () {
  yield* placeLaunchSign;

  yield* Game.on("org.bukkit.event.player.PlayerJoinEvent", (event) =>
    Effect.sync(() => {
      event.getPlayer().sendMessage(Component.text("Right-click any sign to launch.", NamedTextColor.AQUA));
    }));

  yield* Game.on("org.bukkit.event.player.PlayerInteractEvent", (event) =>
    Effect.gen(function* () {
      const block = event.getClickedBlock();
      if (event.getAction() !== Action.RIGHT_CLICK_BLOCK || block === null) return;
      if (!Tag.ALL_SIGNS.isTagged(block.getType())) return;

      event.setCancelled(true);
      const player = event.getPlayer();
      player.setVelocity(player.getVelocity().setY(LAUNCH_SPEED));
      player.playSound(player.getLocation(), Sound.ENTITY_FIREWORK_ROCKET_LAUNCH, 1, 1.2);
      player.sendActionBar(Component.text("Wheee!", NamedTextColor.AQUA));
      yield* Effect.forkScoped(trail(player));
    }));
}));
