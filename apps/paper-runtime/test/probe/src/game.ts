import { fromJava, Game, Jvm, Minecraft, Paper, toJava } from "@minekube/games";
import { Cause, Effect, Exit, Layer, Schema } from "effect";
import { Command, Component, UiSchema, View } from "effect/ui";

// A game that reports what the runtime does for it: which revision answers, on which thread (its own
// handlers, and JS functions Paper or a future calls from other threads), whether a JS number reached a
// `float` parameter, and how Java exceptions and resources reach Effect.
// Used by runtime.e2e.ts, never by players.
const Bukkit = Java.type("org.bukkit.Bukkit");
const Color = Java.type("org.bukkit.Color");
const Text = Java.type("net.kyori.adventure.text.Component");
const DustOptions = Java.type("org.bukkit.Particle$DustOptions");
const FileAlreadyExistsException = Java.type("java.nio.file.FileAlreadyExistsException");
const Files = Java.type("java.nio.file.Files");
const Paths = Java.type("java.nio.file.Paths");
const Sound = Java.type("org.bukkit.Sound");
// The generated types leave out most of `java.lang` and `java.util.concurrent`.
const Thread = (Java.type as (name: string) => { currentThread(): { getName(): string } })("java.lang.Thread");
const CompletableFuture = (Java.type as (name: string) => {
  supplyAsync<A>(supplier: () => A): { thenAccept(consumer: (value: A) => void): unknown };
})("java.util.concurrent.CompletableFuture");

const thread = () => Thread.currentThread().getName();

const dust = new DustOptions(Color.RED, 1.4).getSize().toFixed(1);

// A mounted component, to show what a defect in a Command does to a running game.
const CounterMessage = UiSchema.TaggedEnum({ Asked: {}, Crashed: {} });
class Seen extends Command.Service<Seen>()("probe/Seen", { args: { count: Schema.Int } }) {}
class Crash extends Command.Service<Crash>()("probe/Crash", {}) {}
const Counter = Component.define({
  name: "ProbeCounter",
  model: Schema.Struct({ count: Schema.Int }),
  message: CounterMessage,
}).logic({
  init: ($) => $.set({ count: 0 }),
  update: {
    Asked: ($) => $.evolve({ count: $.model.count + 1 }).run(Seen.make({ count: $.model.count + 1 })),
    Crashed: ($) => $.run(Crash.make()),
  },
});
let mounted = 0;
const counterCommands = Layer.mergeAll(
  Seen.toLayer(Effect.succeed(({ count }) => Effect.sync(() => {
    mounted = count;
  }))),
  // A bug in a Command: Java throws an unchecked exception.
  Crash.toLayer(Effect.succeed(() => Effect.sync(() => {
    Paths.get("\u0000");
  }))),
);
const ProbeCounter = Minecraft.component(Counter).make({
  subscriptions: () => [
    Game.event("org.bukkit.event.server.RemoteServerCommandEvent", (event) => {
      const command = event.getCommand();
      return command === "probe-ask" ? CounterMessage.Asked() : command === "probe-crash" ? CounterMessage.Crashed() : undefined;
    }),
  ],
  view: () => View.text(""),
});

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
  // JS functions Java calls from other threads: an async task without a result, a supplier with one on
  // the common pool, and the callback the pool completes the future with.
  // `runTaskAsynchronously` takes a `Runnable` or a `Consumer`; GraalJS needs the overload named for a JS function.
  const scheduler = Bukkit.getScheduler() as unknown as Record<string, (plugin: unknown, task: () => void) => unknown>;
  const asyncTask = yield* Effect.callback<string>((resume) => {
    scheduler["runTaskAsynchronously(org.bukkit.plugin.Plugin,java.lang.Runnable)"](plugin, () => resume(Effect.succeed(thread())));
  });
  const [supplied, then] = yield* Effect.callback<readonly [string, string]>((resume) => {
    CompletableFuture.supplyAsync(thread).thenAccept((name) => resume(Effect.succeed([name, thread()] as const)));
  });
  const threads = `async=${asyncTask} supplied=${supplied} then=${then}`;
  // A registry value through its generated Schema form and back, against the server's registry.
  const sound = fromJava("org.bukkit.Sound", Sound.ENTITY_PLAYER_LEVELUP);
  const roundTrip = toJava("org.bukkit.Sound", sound) === Sound.ENTITY_PLAYER_LEVELUP;
  const report = () => `probe ${host.getRevision()} primary=${Bukkit.isPrimaryThread()} dust=${dust} sound=${sound} ${roundTrip ? "same" : "different"} ${jvm} ${threads}`;

  yield* Game.on("org.bukkit.event.server.RemoteServerCommandEvent", (event) =>
    Effect.sync(() => {
      const command = event.getCommand();
      if (!command.startsWith("probe")) return;
      event.setCancelled(true);
      // A timer that holds the server thread for 15 ms, to show how the runtime reports a slow call.
      if (command === "probe-slow") {
        setTimeout(() => {
          const end = Date.now() + 15;
          while (Date.now() < end) {}
        }, 0);
      }
      event.getSender().sendMessage(command === "probe-mounted" ? `mounted=${mounted}` : report());
    }));
  yield* Effect.forkScoped(Game.mount(ProbeCounter, {}).pipe(Effect.provide(counterCommands)));

  // Paper pings on a network thread; the runtime must still run this on the server thread.
  yield* Game.on("com.destroystokyo.paper.event.server.PaperServerListPingEvent", (event) =>
    Effect.sync(() => event.motd(Text.text(report()))));
}));
