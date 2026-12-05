import { Network, Velocity } from "@minekube/network";
import { Effect } from "effect";
import { CompletableFuture, Thread } from "./jdk.ts";

// A network bundle that reports what the runtime does for it: which revision answers, on which thread
// events, commands, futures and JS functions Velocity calls from its threads reach it, and which of its
// commands and channels Velocity knows.
// Used by runtime.e2e.ts, never by players.
const BrigadierCommand = Java.type("com.velocitypowered.api.command.BrigadierCommand");
const ChannelIdentifier = Java.type("com.velocitypowered.api.proxy.messages.MinecraftChannelIdentifier");
const PlainText = Java.type("net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer");
const Text = Java.type("net.kyori.adventure.text.Component");

const thread = () => Thread.currentThread().getName();

export default Network.make(Effect.gen(function* () {
  const { host, proxy, plugin } = yield* Velocity;
  const revision = host.getRevision();
  const commands = proxy.getCommandManager();

  // A command of this revision, run from the console: Velocity calls it on its own thread.
  const name = `probe-${revision}`;
  let commandThread = "never";
  const node = BrigadierCommand.literalArgumentBuilder(name)
    .executes(() => {
      commandThread = thread();
      return 1;
    })
    .build();
  yield* Network.register(commands.metaBuilder(name).plugin(plugin).build(), new BrigadierCommand(node));
  yield* Network.channel(ChannelIdentifier.create("probe", revision));
  const ran = yield* Network.future(commands.executeAsync(proxy.getConsoleCommandSource(), name));
  const futureThread = thread();
  // JS functions Velocity calls from its own threads: a scheduled task, a supplier with a result on the
  // common pool, and a future's callback.
  // `buildTask` takes a `Runnable` or a `Consumer`; GraalJS needs the overload named for a JS function.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GraalJS names an overload by its Java signature, a member the generated types do not have.
  const scheduler = proxy.getScheduler() as unknown as Record<string, (plugin: unknown, task: () => void) => { schedule(): unknown }>;
  const scheduled = yield* Effect.callback<string>((resume) => {
    scheduler["buildTask(java.lang.Object,java.lang.Runnable)"](plugin, () => resume(Effect.succeed(thread()))).schedule();
  });
  const supplied = yield* Network.future(CompletableFuture.supplyAsync(thread));
  const callback = yield* Effect.callback<string>((resume) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the generated types leave java.util.concurrent opaque; this is its CompletableFuture.
    const future = commands.executeAsync(proxy.getConsoleCommandSource(), name) as unknown as { thenAccept(consumer: (ran: boolean) => void): unknown };
    future.thenAccept(() => resume(Effect.succeed(thread())));
  });

  const report = () => {
    const aliases = Java.from<string>(commands.getAliases().toArray()).filter((alias) => alias.startsWith("probe-")).sort().join(",");
    // The registrar's implementation lists what is registered; the API has no getter.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a member of Velocity's implementation, which the API types do not have.
    const registrar = proxy.getChannelRegistrar() as unknown as { getModernChannelIds(): java.util.Collection<com.velocitypowered.api.proxy.messages.ChannelIdentifier> };
    const channels = Java.from<com.velocitypowered.api.proxy.messages.ChannelIdentifier>(registrar.getModernChannelIds().toArray()).map((id) => id.getId()).filter((id) => id.startsWith("probe:")).sort().join(",");
    return `probe ${revision} event=${thread()} command=${commandThread} ran=${ran} future=${futureThread} scheduled=${scheduled} supplied=${supplied} callback=${callback} commands=${aliases} channels=${channels}`;
  };

  // Velocity answers status pings on its network threads; the handler must still run on the runtime's.
  // Each revision appends to the description, so a listener left behind shows up twice.
  yield* Network.on("com.velocitypowered.api.event.proxy.ProxyPingEvent", (event) =>
    Effect.sync(() => {
      const ping = event.getPing();
      const description = PlainText.plainText().serialize(ping.getDescriptionComponent() ?? Text.empty());
      event.setPing(ping.asBuilder().description(Text.text(`${description} | ${report()}`)).build());
    }));
}));
