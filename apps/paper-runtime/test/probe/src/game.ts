import { Game, Paper } from "@minekube/games";
import { fromJava, toJava } from "@minekube/paper/schemas";
import { Effect } from "effect";

// A game that reports what the runtime does for it: which revision answers, on which thread,
// and whether a JS number reached a `float` parameter. Used by runtime.e2e.ts, never by players.
const Bukkit = Java.type("org.bukkit.Bukkit");
const Color = Java.type("org.bukkit.Color");
const Component = Java.type("net.kyori.adventure.text.Component");
const DustOptions = Java.type("org.bukkit.Particle$DustOptions");
const Sound = Java.type("org.bukkit.Sound");

const dust = new DustOptions(Color.RED, 1.4).getSize().toFixed(1);

export default Game.make(Effect.gen(function* () {
  const { host } = yield* Paper;
  // A registry value through its generated Schema form and back, against the server's registry.
  const sound = fromJava("org.bukkit.Sound", Sound.ENTITY_PLAYER_LEVELUP);
  const roundTrip = toJava("org.bukkit.Sound", sound) === Sound.ENTITY_PLAYER_LEVELUP;
  const report = () => `probe ${host.getRevision()} primary=${Bukkit.isPrimaryThread()} dust=${dust} sound=${sound} ${roundTrip ? "same" : "different"}`;

  yield* Game.on("org.bukkit.event.server.RemoteServerCommandEvent", (event) =>
    Effect.sync(() => {
      if (event.getCommand() !== "probe") return;
      event.setCancelled(true);
      event.getSender().sendMessage(report());
    }));

  // Paper pings on a network thread; the runtime must still run this on the server thread.
  yield* Game.on("com.destroystokyo.paper.event.server.PaperServerListPingEvent", (event) =>
    Effect.sync(() => event.motd(Component.text(report()))));
}));
