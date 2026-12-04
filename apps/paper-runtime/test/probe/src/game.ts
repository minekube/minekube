import { Game, Paper } from "@minekube/games";
import { Effect } from "effect";

// A game that reports what the runtime does for it: which revision answers, on which thread,
// and whether a JS number reached a `float` parameter. Used by runtime.e2e.ts, never by players.
const Bukkit = Java.type("org.bukkit.Bukkit");
const Color = Java.type("org.bukkit.Color");
const Component = Java.type("net.kyori.adventure.text.Component");
const DustOptions = Java.type("org.bukkit.Particle$DustOptions");

const dust = new DustOptions(Color.RED, 1.4).getSize().toFixed(1);

export default Game.make(Effect.gen(function* () {
  const { host } = yield* Paper;
  const report = () => `probe ${host.getRevision()} primary=${Bukkit.isPrimaryThread()} dust=${dust}`;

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
