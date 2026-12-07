import { fromJava, Jvm, Minestom, MinestomServer, toJava } from "@minekube/minestom";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { Array, Clock, Effect, Layer, Option, Schedule, Schema, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Hub, HubMessage, IssueLoginCode, PlayerId, Prepare, ShowLoginCode, Tell, Welcome } from "./Hub.ts";
import { Files, Path, System } from "./jdk.ts";
import * as Scene from "./scene/minestom.ts";
import { type BlockState, chunks, column, design, fallen, gate, spawn } from "./World.ts";

// The hub's server half: it makes the world World.ts describes, puts players into it, turns Minestom events and
// /login into Hub messages, and runs the Hub's Commands against Minestom and the Minekube API. The hub is a Minekube
// network like any other: this bundle on Minestom with the Minekube runtime (infra/src/Hub.ts).
const Block = Java.type("net.minestom.server.instance.block.Block");
const Component = Java.type("net.kyori.adventure.text.Component");
const CopyToClipboard = Java.type("net.minestom.server.dialog.DialogAction$CopyToClipboard");
const DialogActionButton = Java.type("net.minestom.server.dialog.DialogActionButton");
const DialogAfterAction = Java.type("net.minestom.server.dialog.DialogAfterAction");
const DialogBodyPlainMessage = Java.type("net.minestom.server.dialog.DialogBody$PlainMessage");
const DialogMetadata = Java.type("net.minestom.server.dialog.DialogMetadata");
const MultiActionDialog = Java.type("net.minestom.server.dialog.Dialog$MultiAction");
const ItemStack = Java.type("net.minestom.server.item.ItemStack");
const JavaList = Java.type("java.util.List");
const GameMode = Java.type("net.minestom.server.entity.GameMode");
const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const Material = Java.type("net.minestom.server.item.Material");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Player = Java.type("net.minestom.server.entity.Player");
const Pos = Java.type("net.minestom.server.coordinate.Pos");
const Status = Java.type("net.minestom.server.ping.Status");
const Tag = Java.type("net.minestom.server.tag.Tag");
const TextDecoration = Java.type("net.kyori.adventure.text.format.TextDecoration");
const Title = Java.type("net.kyori.adventure.title.Title");
const Vec = Java.type("net.minestom.server.coordinate.Vec");

type Instance = net.minestom.server.instance.Instance;

/** Marks the world the hub made, to find it again after a swap. */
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

/** The key in the hotbar: using it asks for a login code. */
const keyMaterial = "minecraft:trial_key";
const loginKey = () => {
  const material = Material.fromKey(keyMaterial);
  if (material === null) return undefined;
  return ItemStack.builder(material)
    .customName(Component.text("Log in to mk", NamedTextColor.WHITE).decoration(TextDecoration.ITALIC, false))
    .lore(Component.text("Use it for a one-time code", NamedTextColor.GRAY).decoration(TextDecoration.ITALIC, false))
    .build();
};

/**
 * The hub as players see it: the name in the gate and, where codes are given (`login`), a key floating ahead of the
 * arrival that gives one when clicked.
 */
const HubGame = (world: Instance, login: boolean) =>
  Scene.component(Hub).make({
  subscriptions: () => [
    Minestom.event("net.minestom.server.event.player.PlayerSpawnEvent", (event) => {
      if (!event.isFirstSpawn()) return undefined;
      const player = event.getPlayer();
      return HubMessage.Joined({ player: fromJava("java.util.UUID", player.getUuid()), name: player.getUsername() });
    }),
    Minestom.event("net.minestom.server.event.player.PlayerUseItemEvent", (event) => {
      if (event.getItemStack().material().key().asString() !== keyMaterial) return undefined;
      const player = event.getPlayer();
      return HubMessage.LoginRequested({ player: fromJava("java.util.UUID", player.getUuid()) });
    }),
    Minestom.command("login", (sender) =>
      sender instanceof Player
        ? HubMessage.LoginRequested({ player: fromJava("java.util.UUID", sender.getUuid()) })
        : undefined),
  ],
  view: (h) =>
    h.world.instance(world).children(
      h.textDisplay.at(gate.x, gate.y - 0.4, gate.z + 1.2).scale(7).background(0).lineWidth(400).children(h.span.color("black").children("minekube")),
      h.textDisplay.at(gate.x, gate.y - 1.9, gate.z + 1.2).scale(2.2).background(0).lineWidth(400)
        .children(h.span.color("dark_gray").children("the front door to every network")),
      login && [
        h.itemDisplay.at(key.x, key.y, key.z).item(keyMaterial).scale(1.4).billboard("vertical"),
        h.textDisplay.at(key.x, key.y - 1.05, key.z).scale(0.9).billboard("vertical").background(0)
          .children(h.span.color("dark_gray").children("log in to "), h.span.color("black").bold().children("mk")),
        h.interaction.at(key.x, key.y - 0.7, key.z).size(1.2, 1.4)
          .on("click", (click) => HubMessage.LoginRequested({ player: PlayerId.make(click.player) })),
      ],
    ),
});

/** Where the key floats: ahead of the arrival, on the way to the door. */
const key = { x: spawn.x, y: spawn.y + 1.6, z: spawn.z - 4 } as const;

/** A line in the action bar, the hub's quiet voice. */
const hint = (text: string, color: net.kyori.adventure.text.format.NamedTextColor) => Component.text(text, color);

/** A dialog button. */
const button = (label: string, width: number, action: net.minestom.server.dialog.DialogAction | null) =>
  new DialogActionButton(Component.text(label), null, width, action);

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
        Effect.gen(function* () {
          const online = () => process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", id));
          const player = online();
          if (player === null) return;
          player.setGameMode(GameMode.ADVENTURE);
          player.showTitle(Title.title(
            Component.text("minekube", NamedTextColor.WHITE),
            Component.text(returning ? `welcome back, ${name}` : `welcome, ${name}`, NamedTextColor.GRAY),
          ));
          if (loginServer() === undefined) return;
          const key = loginKey();
          if (key !== undefined) {
            player.getInventory().setItemStack(4, key);
            player.setHeldItemSlot(4);
          }
          // After the title, a quiet hint, a few times over.
          yield* Effect.sleep("3500 millis");
          for (const _ of Array.range(1, 3)) {
            online()?.sendActionBar(hint("Use the key to log in to mk", NamedTextColor.GRAY));
            yield* Effect.sleep("2500 millis");
          }
        });
    })),
    IssueLoginCode.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      const login = loginServer();
      // One client for the revision: building it is most of a first code's wait. Its token is read at each request,
      // as the file is renewed.
      const api = login === undefined ? undefined : yield* HttpApiClient.make(MinekubeApi, {
        baseUrl: login.api,
        transformClient: HttpClient.mapRequestEffect((request) =>
          Jvm.attempt(Files, (files) => files.readString(Path.of(login.token))).pipe(
            Effect.map((file) => HttpClientRequest.bearerToken(request, String.trim(file))),
            // Without the token the API refuses, and the player hears that there is no code.
            Effect.orElseSucceed(() => request),
          )
        ),
      }).pipe(Effect.provide(FetchHttpClient.layer));
      return ({ player }) => {
        if (api === undefined) return Effect.succeed(HubMessage.LoginFailed({ player, reason: "this server gives no login codes" }));
        // The name Mojang gave the player when they joined, which the code is for.
        const name = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", player))?.getUsername();
        if (name === undefined) return Effect.succeed(HubMessage.LoginFailed({ player, reason: "you left before the code came" }));
        return Effect.gen(function* () {
          const issued = yield* api.login.login({ payload: { id: player, name } });
          return HubMessage.LoginIssued({ player, code: issued.code, expiresAt: issued.expiresAt });
        }).pipe(
          Effect.timeout("10 seconds"),
          Effect.catch((error) =>
            Effect.as(Effect.logWarning(`No login code for ${name}`, error), HubMessage.LoginFailed({ player, reason: "the Minekube API did not answer; try again" }))),
        );
      };
    })),
    ShowLoginCode.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player: id, code, expiresAt }) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.sync(() => {
            const player = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", id));
            if (player === null) return;
            const minutes = Math.max(1, Math.round((expiresAt - now) / 60_000));
            const body = Component.text("Your one-time code, good for ", NamedTextColor.GRAY)
              .append(Component.text(`${minutes} minutes`, NamedTextColor.WHITE))
              .appendNewline().appendNewline()
              .append(Component.text(code, NamedTextColor.WHITE, TextDecoration.BOLD))
              .appendNewline().appendNewline()
              .append(Component.text("Run ", NamedTextColor.GRAY))
              .append(Component.text(loginCommand(code), NamedTextColor.WHITE))
              .append(Component.text(", or hand your agent the command.", NamedTextColor.GRAY));
            const metadata = new DialogMetadata(
              Component.text("Log in to mk"),
              null,
              true,
              false,
              DialogAfterAction.NONE,
              JavaList.of(new DialogBodyPlainMessage(body, 300)),
              JavaList.of(),
            );
            player.showDialog(new MultiActionDialog(
              metadata,
              JavaList.of(
                button("Copy code", 130, new CopyToClipboard(code)),
                button("Copy command", 130, new CopyToClipboard(loginCommand(code))),
              ),
              button("Done", 200, null),
              2,
            ));
          }));
    })),
    Tell.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player, text }) =>
        Effect.sync(() => process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", player))?.sendActionBar(hint(text, NamedTextColor.RED)));
    })),
  );

export default Minestom.make(Effect.gen(function* () {
  const world = yield* hubWorld;
  // The server list shows the hub by name, as the Paper hub did with its motd.
  const listed = Component.text("minekube", NamedTextColor.WHITE)
    .append(Component.newline())
    .append(Component.text("the front door to every network", NamedTextColor.GRAY));
  yield* Minestom.on("net.minestom.server.event.server.ServerListPingEvent", (event) =>
    Effect.sync(() => event.setStatus(Status.builder(event.getStatus()).description(listed).build())));
  // Every player arrives at the plane's middle.
  yield* Minestom.on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", (event) =>
    Effect.sync(() => {
      event.setSpawningInstance(world);
      event.getPlayer().setRespawnPoint(arrival);
    }));
  // The key stays in the hotbar.
  yield* Minestom.on("net.minestom.server.event.item.ItemDropEvent", (event) => Effect.sync(() => event.setCancelled(true)));
  // Who walks off the plane falls into the void, and comes back to its middle.
  yield* Effect.forkScoped(
    Effect.sync(() => {
      for (const player of Array.fromIterable(world.getPlayers())) if (player.getPosition().y() < fallen) player.teleport(arrival);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Bringing players back from the void failed", cause)),
      Effect.repeat(Schedule.spaced("250 millis")),
    ),
  );
  return yield* Scene.mount(HubGame(world, loginServer() !== undefined), {}).pipe(Effect.provide(commands(world)));
}));
