import { fromJava, Game, Jvm, Paper, toJava } from "@minekube/games";
import { Cause, Effect, Exit } from "effect";

// A game that reports what the runtime does for it: which revision answers, on which thread,
// whether a JS number reached a `float` parameter, and how Java exceptions and resources reach Effect.
// Used by runtime.e2e.ts, never by players.
const Bukkit = Java.type("org.bukkit.Bukkit");
const Color = Java.type("org.bukkit.Color");
const Component = Java.type("net.kyori.adventure.text.Component");
const DustOptions = Java.type("org.bukkit.Particle$DustOptions");
const FileAlreadyExistsException = Java.type("java.nio.file.FileAlreadyExistsException");
const Files = Java.type("java.nio.file.Files");
const Sound = Java.type("org.bukkit.Sound");

const dust = new DustOptions(Color.RED, 1.4).getSize().toFixed(1);

export default Game.make(Effect.gen(function* () {
  const { host, plugin } = yield* Paper;
  const folder = plugin.getDataFolder().toPath();
  const file = folder.resolve("probe.txt");
  yield* Jvm.attempt(Files, (files) => files.writeString(file, "probe"));
  // A declared checked exception is the typed failure, the Java exception itself.
  const checked = yield* Jvm.attempt(Files, (files) => files.createDirectory(folder)).pipe(
    Effect.match({ onFailure: (error) => error instanceof FileAlreadyExistsException ? "FileAlreadyExistsException" : String(error), onSuccess: () => "none" }),
  );
  // An unchecked one is a defect.
  const unchecked = yield* Jvm.attempt(Files, (files) => files.size(null as never)).pipe(
    Effect.exit,
    Effect.map((exit) => Exit.isFailure(exit) && Cause.hasDies(exit.cause) ? "defect" : "failure"),
  );
  // A resource is closed with its Scope: reading afterwards fails.
  const reader = yield* Effect.scoped(Jvm.acquire(Files, (files) => files.newBufferedReader(file)));
  const closed = yield* Jvm.attempt(reader, (open) => open.ready()).pipe(
    Effect.match({ onFailure: () => true, onSuccess: () => false }),
  );
  const jvm = `checked=${checked} unchecked=${unchecked} closed=${closed}`;
  // A registry value through its generated Schema form and back, against the server's registry.
  const sound = fromJava("org.bukkit.Sound", Sound.ENTITY_PLAYER_LEVELUP);
  const roundTrip = toJava("org.bukkit.Sound", sound) === Sound.ENTITY_PLAYER_LEVELUP;
  const report = () => `probe ${host.getRevision()} primary=${Bukkit.isPrimaryThread()} dust=${dust} sound=${sound} ${roundTrip ? "same" : "different"} ${jvm}`;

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
