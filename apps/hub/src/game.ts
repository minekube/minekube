import { fromJava, Jvm, Minestom, MinestomServer, toJava } from "@minekube/minestom";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { Array, Clock, Effect, Layer, Option, Schedule, Schema, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { View } from "effect/ui";
import { Hub, HubMessage, IssueLoginCode, Prepare, ShowLoginCode, Tell, Welcome } from "./Hub.ts";
import { Files, Path, System } from "./jdk.ts";
import { type BlockState, chunks, column, design, fallen, spawn, welcome } from "./World.ts";

// The hub's server half: it makes the world World.ts describes, puts players into it, turns Minestom events and
// /login into Hub messages, and runs the Hub's Commands against Minestom and the Minekube API. The hub is a Minekube
// network like any other: this bundle on Minestom with the Minekube runtime (infra/src/Hub.ts).
const BillboardConstraints = Java.type("net.minestom.server.entity.metadata.display.AbstractDisplayMeta$BillboardConstraints");
const Block = Java.type("net.minestom.server.instance.block.Block");
const ClickEvent = Java.type("net.kyori.adventure.text.event.ClickEvent");
const Component = Java.type("net.kyori.adventure.text.Component");
const Entity = Java.type("net.minestom.server.entity.Entity");
const EntityType = Java.type("net.minestom.server.entity.EntityType");
const GameMode = Java.type("net.minestom.server.entity.GameMode");
const HoverEvent = Java.type("net.kyori.adventure.text.event.HoverEvent");
const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Player = Java.type("net.minestom.server.entity.Player");
const Pos = Java.type("net.minestom.server.coordinate.Pos");
const Status = Java.type("net.minestom.server.ping.Status");
const Tag = Java.type("net.minestom.server.tag.Tag");
const TextDecoration = Java.type("net.kyori.adventure.text.format.TextDecoration");
const TextDisplayMeta = Java.type("net.minestom.server.entity.metadata.display.TextDisplayMeta");
const Title = Java.type("net.kyori.adventure.title.Title");
const Vec = Java.type("net.minestom.server.coordinate.Vec");

type Instance = net.minestom.server.instance.Instance;

const repository = "https://github.com/minekube/minekube";

/** Marks what the hub made and finds again after a swap: its world (`world`) and the welcome floating in it (`welcome`). */
const hub = Tag.String("minekube-hub");
/** The `World.design` the world was last built from. */
const built = Tag.Integer("minekube-hub-design");

const arrival = new Pos(spawn.x, spawn.y, spawn.z, spawn.yaw, spawn.pitch);

/**
 * Where this hub asks for login codes: the Minekube API, and the file with a token the API trusts as a login server's
 * (`infra/src/Hub.ts`; locally `mk server --login-server`). A hub without them gives no codes.
 */
const loginServer = () => {
  const api = System.getenv("MINEKUBE_API");
  const token = System.getenv("MINEKUBE_LOGIN_TOKEN");
  // mk server sets both, empty when the server is no login server.
  return api === null || token === null || api === "" || token === "" ? undefined : { api, token };
};

/**
 * The command that logs in with `code` at this hub's API, naming it only where it is not mk's default:
 * MINEKUBE_LOGIN_API says how (empty for the default, a short name such as staging), else the API's URL.
 */
const loginCommand = (code: string) => {
  const api = System.getenv("MINEKUBE_LOGIN_API") ?? loginServer()?.api ?? "";
  return api === "" ? `mk login --code ${code}` : `mk login --api ${api} --code ${code}`;
};

class UnknownBlock extends Schema.TaggedError<UnknownBlock, { readonly brand: unique symbol }>()("UnknownBlock", { state: Schema.String }) {
  override get message() {
    return `World.ts names ${this.state}, which Minestom does not know`;
  }
}

/** Every block World.ts places, as Minestom's, once: the generator then only looks them up. */
const blocksOfWorld = Effect.gen(function* () {
  const states = new Set(Array.flatMap(chunks, ([chunkX, chunkZ]) =>
    Array.flatMap(Array.range(chunkX * 16, chunkX * 16 + 15), (x) =>
      Array.flatMap(Array.range(chunkZ * 16, chunkZ * 16 + 15), (z) => Array.map(column(x, z), (run) => run.block)))));
  const blocks = new Map<BlockState, net.minestom.server.instance.block.Block>();
  for (const state of states) {
    const block = Block.fromState(state);
    if (block === null) return yield* Effect.die(UnknownBlock.make({ state }));
    blocks.set(state, block);
  }
  return blocks;
});

/**
 * The hub's world: the instance an earlier revision made, else a new one. Its chunks are loaded here and nowhere
 * else (no chunk loads as players walk), so the generator and the chunk supplier, functions of this revision, run only
 * while it does. A world built from another design is built again, chunk by chunk, players on it.
 */
const hubWorld = Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  const instances = process.instance();
  const blocks = yield* blocksOfWorld;
  const air = Block.fromKey("minecraft:air");
  const generate = (unit: net.minestom.server.instance.generator.GenerationUnit) => {
    const start = unit.absoluteStart();
    const end = unit.absoluteEnd();
    const modifier = unit.modifier();
    // Everything the unit held before: a world built again keeps nothing of the old design.
    if (air !== null) modifier.fill(air);
    for (let x = start.blockX(); x < end.blockX(); x++) {
      for (let z = start.blockZ(); z < end.blockZ(); z++) {
        for (const run of column(x, z)) {
          const block = blocks.get(run.block);
          if (block === undefined) continue;
          if (run.to - run.from === 1) modifier.setBlock(x, run.from, z, block);
          else modifier.fill(new Vec(x, run.from, z), new Vec(x + 1, run.to, z + 1), block);
        }
      }
    }
  };
  const found = Array.findFirst(Array.fromIterable(instances.getInstances()), (instance) => instance.getTag(hub) === "world");
  const world: Instance = Option.getOrElse(found, () => {
    const created = instances.createInstanceContainer();
    created.setTag(hub, "world");
    created.enableAutoChunkLoad(false);
    return created;
  });
  // Light as the client computes it, so leaves and the pavilion cast shade.
  world.setChunkSupplier((instance: Instance, x: number, z: number) => new LightingChunk(instance, x, z));
  yield* Effect.acquireRelease(Effect.sync(() => world.setGenerator(generate)), () => Effect.sync(() => world.setGenerator(null)));
  const fresh = Option.isNone(found);
  yield* Effect.forEach(chunks, ([x, z]) => Minestom.future(world.loadChunk(x, z)), { concurrency: "unbounded", discard: true });
  if (!fresh && world.getTag(built) !== design) {
    yield* Effect.forEach(chunks, ([x, z]) => Minestom.future(world.generateChunk(x, z, generate)), { concurrency: "unbounded", discard: true });
    yield* Effect.log("Built the hub's world again from its new design");
  }
  world.setTag(built, design);
  return world;
}).pipe(Effect.orDie);

/** The welcome floating over the north path, a text display, for as long as this revision runs. */
const welcomeSign = (world: Instance) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      // One a revision left behind, as when it stopped without cleaning up.
      for (const entity of Array.fromIterable(world.getEntities())) if (entity.getTag(hub) === "welcome") entity.remove();
      const type = EntityType.fromKey("minecraft:text_display");
      if (type === null) return undefined;
      const display = new Entity(type);
      display.setTag(hub, "welcome");
      display.setNoGravity(true);
      const meta = display.getEntityMeta();
      if (meta instanceof TextDisplayMeta) {
        meta.setText(
          Component.text("Minekube", NamedTextColor.AQUA).decorate(TextDecoration.BOLD)
            .appendNewline()
            .append(Component.text("Welcome to the hub", NamedTextColor.WHITE))
            .appendNewline()
            .append(Component.text(loginServer() === undefined ? "Build your own: see the chat" : "Click [Log in] in the chat", NamedTextColor.GRAY)),
        );
        meta.setBillboardRenderConstraints(BillboardConstraints.CENTER);
        meta.setScale(new Vec(2.2, 2.2, 2.2));
        meta.setShadow(true);
        // ARGB, as the signed int Java takes: mostly opaque, nearly black.
        meta.setBackgroundColor(0xb0101418 | 0);
        meta.setLineWidth(200);
      }
      yield* Minestom.future(display.setInstance(world, new Pos(welcome.x, welcome.y, welcome.z))).pipe(Effect.orDie);
      return display;
    }),
    (display) => Effect.sync(() => display?.remove()),
  );

const HubGame = Minestom.component(Hub).make({
  subscriptions: () => [
    Minestom.event("net.minestom.server.event.player.PlayerSpawnEvent", (event) => {
      if (!event.isFirstSpawn()) return undefined;
      const player = event.getPlayer();
      return HubMessage.Joined({ player: fromJava("java.util.UUID", player.getUuid()), name: player.getUsername() });
    }),
    Minestom.command("login", (sender) =>
      sender instanceof Player
        ? HubMessage.LoginRequested({ player: fromJava("java.util.UUID", sender.getUuid()), name: sender.getUsername() })
        : undefined),
  ],
  view: () => View.text(""),
});

const copyable = (text: string, color: net.kyori.adventure.text.format.NamedTextColor) =>
  Component.text(text, color)
    .clickEvent(ClickEvent.copyToClipboard(text))
    .hoverEvent(HoverEvent.showText(Component.text("Click to copy", NamedTextColor.GRAY)));

/** The hub's Commands, against Minestom and its world. */
const commands = (world: Instance) =>
  Layer.mergeAll(
    Prepare.toLayer(Effect.succeed(() =>
      Effect.sync(() => {
        world.setTime(6000);
        world.defaultClock()?.pause();
      })
    )),
    Welcome.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player: id, name, returning }) =>
        Effect.sync(() => {
          const player = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", id));
          if (player === null) return;
          player.setGameMode(GameMode.ADVENTURE);
          player.showTitle(Title.title(Component.text("Minekube", NamedTextColor.AQUA), Component.text("hub", NamedTextColor.GRAY)));
          player.sendMessage(Component.text(returning ? `Welcome back, ${name}.` : `Welcome to Minekube, ${name}.`, NamedTextColor.AQUA));
          player.sendMessage(Component.text(
            "This hub is a Minekube network: Minestom running an Effect bundle, reached through a relay.",
            NamedTextColor.GRAY,
          ));
          player.sendMessage(
            Component.text("Build your own: ", NamedTextColor.GRAY)
              .append(Component.text(repository, NamedTextColor.AQUA).clickEvent(ClickEvent.openUrl(repository))),
          );
          if (loginServer() !== undefined) {
            player.sendMessage(
              Component.text("Your Minecraft account is your Minekube account: ", NamedTextColor.GRAY).append(
                Component.text("[Log in]", NamedTextColor.GREEN)
                  .clickEvent(ClickEvent.runCommand("/login"))
                  .hoverEvent(HoverEvent.showText(Component.text("A one-time code for mk login", NamedTextColor.GRAY))),
              ),
            );
          }
        });
    })),
    IssueLoginCode.toLayer(Effect.succeed(({ player, name }) => {
      const login = loginServer();
      if (login === undefined) return Effect.succeed(HubMessage.LoginFailed({ player, reason: "this server gives no login codes" }));
      return Effect.gen(function* () {
        const file = yield* Jvm.attempt(Files, (files) => files.readString(Path.of(login.token)));
        const token = String.trim(file);
        const api = yield* HttpApiClient.make(MinekubeApi, {
          baseUrl: login.api,
          transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
        });
        const issued = yield* api.login.login({ payload: { id: player, name } });
        return HubMessage.LoginIssued({ player, code: issued.code, expiresAt: issued.expiresAt });
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.catch((error) =>
          Effect.as(Effect.logWarning(`No login code for ${name}`, error), HubMessage.LoginFailed({ player, reason: "the Minekube API did not answer; try again" }))),
        Effect.provide(FetchHttpClient.layer),
      );
    })),
    ShowLoginCode.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player: id, code, expiresAt }) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.sync(() => {
            const player = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", id));
            if (player === null) return;
            const minutes = Math.max(1, Math.round((expiresAt - now) / 60_000));
            player.sendMessage(
              Component.text(`Your login code, once, for ${minutes} min: `, NamedTextColor.GRAY).append(copyable(code, NamedTextColor.GREEN)),
            );
            player.sendMessage(
              Component.text("For an agent: ", NamedTextColor.GRAY).append(copyable(loginCommand(code), NamedTextColor.AQUA)),
            );
          }));
    })),
    Tell.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player, text }) =>
        Effect.sync(() => process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", player))?.sendMessage(Component.text(text, NamedTextColor.RED)));
    })),
  );

export default Minestom.make(Effect.gen(function* () {
  const world = yield* hubWorld;
  yield* welcomeSign(world);
  // The server list shows the hub by name, as the Paper hub did with its motd.
  const listed = Component.text("Minekube", NamedTextColor.AQUA, TextDecoration.BOLD)
    .append(Component.text(" hub", NamedTextColor.WHITE).decoration(TextDecoration.BOLD, false))
    .append(Component.newline())
    .append(Component.text("Log in for mk, then build your own network", NamedTextColor.GRAY).decoration(TextDecoration.BOLD, false));
  yield* Minestom.on("net.minestom.server.event.server.ServerListPingEvent", (event) =>
    Effect.sync(() => event.setStatus(Status.builder(event.getStatus()).description(listed).build())));
  // Every player arrives on the plaza.
  yield* Minestom.on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", (event) =>
    Effect.sync(() => {
      event.setSpawningInstance(world);
      event.getPlayer().setRespawnPoint(arrival);
    }));
  // Who walks off the island falls into the void, and comes back to the plaza.
  yield* Effect.forkScoped(
    Effect.sync(() => {
      for (const player of Array.fromIterable(world.getPlayers())) if (player.getPosition().y() < fallen) player.teleport(arrival);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Bringing players back from the void failed", cause)),
      Effect.repeat(Schedule.spaced("250 millis")),
    ),
  );
  return yield* Minestom.mount(HubGame, {}).pipe(Effect.provide(commands(world)));
}));
