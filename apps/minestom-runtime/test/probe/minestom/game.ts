import { Minestom, MinestomServer } from "@minekube/minestom";
import { Array, Clock, Effect, Option, Order, pipe, Schedule, Schema, Stream, String } from "effect";
import { Command as UiCommand, Component as UiComponent, Subscription, UiSchema } from "effect/ui";
import { CompletableFuture, System, Thread } from "./jdk.ts";

// A game that reports what the runtime does for it, in its answer to status pings: which revision answers, on which
// thread events, its world's generator, scheduled tasks and JS functions Minestom calls from its threads reach it, and
// which of its commands Minestom knows. It also is a game, the smallest one: a flat world it creates itself, which
// players spawn in and are welcomed to. Used by runtime.e2e.ts, never by players.
const Block = Java.type("net.minestom.server.instance.block.Block");
const Component = Java.type("net.kyori.adventure.text.Component");
const Command = Java.type("net.minestom.server.command.builder.Command");
const PlainText = Java.type("net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer");
const Pos = Java.type("net.minestom.server.coordinate.Pos");
const Status = Java.type("net.minestom.server.ping.Status");
const ActionBarPacket = Java.type("net.minestom.server.network.packet.server.play.ActionBarPacket");
const MinecraftServer = Java.type("net.minestom.server.MinecraftServer");
const Tag = Java.type("net.minestom.server.tag.Tag");

const thread = () => Thread.currentThread().getName();

// A countdown from 3 as a game writes a timer: a Subscription to a Schedule its Model asks for only while it counts.
const CountdownMessage = UiSchema.TaggedEnum({ Ticked: {} });
class Counted extends UiCommand.Service<Counted>()("probe/Counted", { args: { ticks: Schema.Int } }) {}
const Countdown = UiComponent.define({
  name: "ProbeCountdown",
  model: Schema.Struct({ remaining: Schema.Int }),
  message: CountdownMessage,
}).logic({
  init: () => ({ remaining: 3 }),
  update: {
    Ticked: ($) => $.set({ remaining: $.model.remaining - 1 }).run(Counted.make({ ticks: 4 - $.model.remaining })),
  },
  subscriptions: ({ model }) => [
    model.remaining > 0 && Subscription.make("countdown", Stream.fromSchedule(Schedule.spaced("100 millis")).pipe(Stream.as(CountdownMessage.Ticked()))),
  ],
});
let counted = 0;

/** Marks the probe's world, which outlives a revision: worlds belong to the server, as on Paper. */
const world = Tag.String("minekube-probe");

export default Minestom.make(Effect.gen(function* () {
  const { host, process } = yield* MinestomServer;
  const revision = host.getRevision();
  // When this revision started: a revision loaded again would start anew.
  const started = yield* Clock.currentTimeMillis;
  const instances = process.instance();

  // The world: the one an earlier revision made, else a new one. Its generator is this revision's, a JS function that
  // stops working with the revision, so it goes with it.
  const instance = pipe(
    Array.fromIterable(instances.getInstances()),
    Array.findFirst((existing) => existing.getTag(world) === "flat"),
    Option.getOrElse(() => {
      const created = instances.createInstanceContainer();
      created.setTag(world, "flat");
      return created;
    }),
  );
  // Block.GRASS_BLOCK is a constant of a package-private interface, which GraalJS does not reach through Block.
  const grass = Block.fromKey("minecraft:grass_block");
  let generatorThread = "never";
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      instance.setGenerator((unit) => {
        generatorThread = thread();
        if (grass !== null) unit.modifier().fillHeight(0, 40, grass);
      })
    ),
    () => Effect.sync(() => instance.setGenerator(null)),
  );
  // A chunk generated now, on Minestom's threads, so the report names the generator's thread before anyone joined:
  // one no revision loaded before, as the world keeps those.
  yield* Minestom.future(instance.loadChunk(100 + instance.getChunks().size(), 4)).pipe(Effect.orDie);
  const callbackThread = thread();

  // Players spawn in the world on its grass, and are welcomed; the report names whom.
  const welcomed: string[] = [];
  yield* Minestom.on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", (event) =>
    Effect.sync(() => {
      event.setSpawningInstance(instance);
      event.getPlayer().setRespawnPoint(new Pos(0.5, 40, 0.5));
    }));
  yield* Minestom.on("net.minestom.server.event.player.PlayerSpawnEvent", (event) =>
    Effect.sync(() => {
      if (!event.isFirstSpawn()) return;
      event.getPlayer().sendMessage(Component.text(`Welcome to the Minestom probe ${revision}`));
      welcomed.push(event.getPlayer().getUsername());
    }));

  // For notices.e2e.ts: whether this is a development instance, which revision of its other bundle started (a system
  // property that bundle sets), the players of permission level 4 (operators, as MINEKUBE_DEV_OPS makes them), and the
  // action bars Minestom sent players, as `<player>:<text>`: the runtime's notices of that bundle's swaps. The client of Minestom's version logs no action bar, so the probe tells what reached them.
  const shown: string[] = [];
  const operators = () =>
    Array.join(Array.map(Array.filter(Array.fromIterable(MinecraftServer.getConnectionManager().getOnlinePlayers()), (player) => player.getPermissionLevel() >= 4), (player) => player.getUsername()), ",");
  yield* Minestom.on("net.minestom.server.event.player.PlayerPacketOutEvent", (event) =>
    Effect.sync(() => {
      const packet = event.getPacket();
      if (packet instanceof ActionBarPacket) shown.push(`${event.getPlayer().getUsername()}:${PlainText.plainText().serialize(packet.text())}`);
    }));

  // A command of this revision, run from the console.
  const name = `probe-${revision}`;
  let commandThread = "never";
  const command = new Command(name);
  command.setDefaultExecutor(() => {
    commandThread = thread();
  });
  yield* Minestom.register(command);
  const ran = process.command().executeServerCommand(name).getType().toString();

  // JS functions Minestom and the JDK call from their own threads: a task on the runtime's schedule and a supplier
  // with a result on the common pool.
  const scheduled = yield* Effect.as(Effect.sleep("50 millis"), thread());
  const supplied = yield* Minestom.future(CompletableFuture.supplyAsync(thread)).pipe(Effect.orDie);

  yield* Effect.forkScoped(Minestom.mount(Minestom.component(Countdown).make({}), {}).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the countdown's entry point: its one Command
    Effect.provide(Counted.toLayer(Effect.succeed(({ ticks }) => Effect.sync(() => {
      counted = ticks;
    })))),
  ));

  const report = () => {
    const commands = pipe(
      Array.fromIterable(process.command().getCommands()),
      Array.map((registered) => registered.getName()),
      Array.filter(String.startsWith("probe-")),
      Array.sort(Order.String),
      Array.join(","),
    );
    return `probe ${revision} event=${thread()} generator=${generatorThread} callback=${callbackThread} command=${commandThread} ran=${ran} scheduled=${scheduled} supplied=${supplied} commands=${commands} countdown=${counted} welcomed=${Array.join(welcomed, ",")} started=${started} development=${System.getenv("MINEKUBE_DEV") === "1"} notice=${System.getProperty("minekube.notice-probe") ?? ""} operators=${operators()} shown=${Array.join(shown, ",")}`;
  };

  // Minestom answers status pings on the connection's own thread; the handler must still run on the runtime's. Each
  // revision appends to the description, so a listener left behind shows up twice.
  yield* Minestom.on("net.minestom.server.event.server.ServerListPingEvent", (event) =>
    Effect.sync(() => {
      const status = event.getStatus();
      const description = PlainText.plainText().serialize(status.description());
      event.setStatus(Status.builder(status).description(Component.text(`${description} | ${report()}`)).build());
    }));
}));
