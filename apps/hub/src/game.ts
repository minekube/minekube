import { fromJava, Jvm, Minestom, MinestomServer, toJava } from "@minekube/minestom";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { Array, Clock, Effect, Layer, Option, Schedule, Schema, Stream, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Subscription } from "effect/ui";
import logo from "../../website/public/minekube-logo.png?inline";
import { clock } from "./departures.ts";
import { Hub, HubMessage, IssueLoginCode, PlayerId, Prepare, Tell, Welcome } from "./Hub.ts";
import { Files, Path, System } from "./jdk.ts";
import * as Board from "./kit/Board.ts";
import { Dialog } from "./kit/Dialog.ts";
import { Key } from "./kit/Key.ts";
import { TabList } from "./kit/TabList.ts";
import * as Scene from "./scene/minestom.ts";
import { departureBoard } from "./styles/board.ts";
import { brandPanel, colors } from "./styles/brand.ts";
import { helpDialog, loginDialog } from "./styles/dialogs.ts";
import { keyItem, loginKey } from "./styles/key.ts";
import { hubTabList } from "./styles/tabList.ts";
import { posts } from "./Website.ts";
import { type BlockState, chunks, column, design, fallen, gate, spawn } from "./World.ts";

// The hub's server half: it makes the world World.ts describes, puts players into it, turns Minestom events,
// /login and /help into Hub messages, draws the Hub's model with the headless pieces of `kit/` in the look of
// `styles/`, and runs the Hub's Commands against Minestom and the Minekube API. The hub is a Minekube
// network like any other: this bundle on Minestom with the Minekube runtime (infra/src/Hub.ts).
const Block = Java.type("net.minestom.server.instance.block.Block");
const Component = Java.type("net.kyori.adventure.text.Component");
const ItemStack = Java.type("net.minestom.server.item.ItemStack");
const GameMode = Java.type("net.minestom.server.entity.GameMode");
const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const Material = Java.type("net.minestom.server.item.Material");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Player = Java.type("net.minestom.server.entity.Player");
const Pos = Java.type("net.minestom.server.coordinate.Pos");
const Status = Java.type("net.minestom.server.ping.Status");
const Tag = Java.type("net.minestom.server.tag.Tag");
const TextColor = Java.type("net.kyori.adventure.text.format.TextColor");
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
const hotbarKey = () => {
  const material = Material.fromKey(keyItem);
  if (material === null) return undefined;
  return ItemStack.builder(material)
    .customName(Component.text("Log in to mk", NamedTextColor.WHITE).decoration(TextDecoration.ITALIC, false))
    .lore(Component.text("Use it for a one-time code", NamedTextColor.GRAY).decoration(TextDecoration.ITALIC, false))
    .build();
};

/** The blog's newest posts, from the website's sources as Vite read them when it built the bundle. */
const blog = posts(import.meta.glob<string>("../../website/src/content/docs/blog/*.md", { query: "?raw", import: "default", eager: true }));

/** Where things stand in the plane's world, facing the arrival. */
const places = {
  /** The logo and the name, in the gate, on the plane of its south face. */
  brand: { x: gate.x, y: gate.y + 3, z: gate.z + 1.5, yaw: 0 },
  /** The departure board, in the gate below them. */
  board: { x: gate.x, y: gate.y - 5, z: gate.z + 1.5, yaw: 0 },
  /** The login key, to the left of the arrival and low, out of the view down the channel. */
  key: { x: spawn.x - 2.5, y: spawn.y + 1.1, z: spawn.z - 4 },
} as const;

/** The player of a view's event, as the Hub names players. */
const playerOf = (id: string) => PlayerId.make(id);

/**
 * The hub as players see it, drawn from the Hub's model: the brand and the departure board in the gate, the login
 * key where codes are given (`login`), the tab list, and each player's open dialog.
 */
const HubGame = (world: Instance, login: boolean) =>
  Scene.component(Hub).make({
  subscriptions: ($) => [
    // The board's clock, and its flaps while they turn.
    Subscription.make("clock", Stream.tick("1 second").pipe(Stream.mapEffect(() => Clock.currentTimeMillis), Stream.map((now) => HubMessage.Ticked({ now })))),
    Board.flapping($.model.board, HubMessage.Flapped()),
    Minestom.event("net.minestom.server.event.player.PlayerSpawnEvent", (event) => {
      if (!event.isFirstSpawn()) return undefined;
      const player = event.getPlayer();
      return HubMessage.Joined({ player: fromJava("java.util.UUID", player.getUuid()), name: player.getUsername() });
    }),
    Minestom.event("net.minestom.server.event.player.PlayerDisconnectEvent", (event) =>
      HubMessage.Left({ player: fromJava("java.util.UUID", event.getPlayer().getUuid()) })),
    Minestom.event("net.minestom.server.event.player.PlayerUseItemEvent", (event) => {
      if (event.getItemStack().material().key().asString() !== keyItem) return undefined;
      return HubMessage.LoginRequested({ player: fromJava("java.util.UUID", event.getPlayer().getUuid()) });
    }),
    Minestom.command("login", (sender) =>
      sender instanceof Player ? HubMessage.LoginRequested({ player: fromJava("java.util.UUID", sender.getUuid()) }) : undefined),
    Minestom.command("help", (sender) =>
      sender instanceof Player ? HubMessage.HelpRequested({ player: fromJava("java.util.UUID", sender.getUuid()) }) : undefined),
  ],
  view: (h, model) =>
    h.world.instance(world).children(
      ...brandPanel(h, { at: places.brand, logo, size: 3 }),
      Board.Board({ state: model.board, view: (parts) => departureBoard(h, parts, { at: places.board, scale: 2.4 }) }),
      login && Key(h, {
        at: places.key,
        size: 1.2,
        player: playerOf,
        onUse: (player) => HubMessage.LoginRequested({ player }),
        view: (parts) => loginKey(h, parts),
      }),
      TabList(h, { players: model.online, view: (parts) => hubTabList(h, parts, { posts: blog, time: model.time }) }),
      ...Array.map(model.open, (open) =>
        h.viewer.player(open.player).key(open.player).children(
          Dialog(h, {
            open: true,
            opened: open.times,
            onClose: () => HubMessage.DialogClosed({ player: open.player }),
            view: (parts) =>
              open.dialog === "help"
                ? helpDialog(h, parts, { login, posts: blog, onLogin: () => HubMessage.LoginRequested({ player: open.player }) })
                : loginDialog(h, parts, {
                  code: Option.match(Array.findFirst(model.codes, (issued) => issued.player === open.player), {
                    onNone: () => (model.loggingIn.includes(open.player) ? { _tag: "Coming" as const } : { _tag: "Expired" as const }),
                    onSome: (issued) =>
                      model.loggingIn.includes(open.player)
                        ? { _tag: "Coming" as const }
                        : { _tag: "Held" as const, code: issued.code, command: loginCommand(issued.code), until: clock(issued.expiresAt) },
                  }),
                  onNewCode: () => HubMessage.NewCodeRequested({ player: open.player }),
                }),
          }),
        )),
    ),
});

/** A line in the action bar, the hub's quiet voice. */
const hint = (text: string, color: net.kyori.adventure.text.format.NamedTextColor) => Component.text(text, color);

/** The hub's Commands, against Minestom and its world. */
const commands = (world: Instance) =>
  Layer.mergeAll(
    Prepare.toLayer(Effect.succeed(() =>
      Effect.sync(() => {
        world.setTime(6000);
        world.defaultClock()?.pause();
        return HubMessage.Present({
          players: Array.map(Array.fromIterable(world.getPlayers()), (player) => ({
            player: fromJava("java.util.UUID", player.getUuid()),
            name: player.getUsername(),
          })),
        });
      })
    )),
    Welcome.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player: id, name, returning }) =>
        Effect.sync(() => {
          const player = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", id));
          if (player === null) return;
          player.setGameMode(GameMode.ADVENTURE);
          player.showTitle(Title.title(
            Component.text("Minekube", TextColor.fromHexString(colors.orange)),
            Component.text(returning ? `welcome back, ${name}` : `welcome, ${name}`, TextColor.fromHexString(colors.ink)),
          ));
          if (loginServer() === undefined) return;
          const key = hotbarKey();
          if (key !== undefined) {
            player.getInventory().setItemStack(4, key);
            player.setHeldItemSlot(4);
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
    Tell.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player, text }) =>
        Effect.sync(() => process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", player))?.sendActionBar(hint(text, NamedTextColor.RED)));
    })),
  );

export default Minestom.make(Effect.gen(function* () {
  const world = yield* hubWorld;
  // The server list shows the hub by name, as the Paper hub did with its motd.
  const listed = Component.text("Minekube", TextColor.fromHexString(colors.orange))
    .append(Component.newline())
    .append(Component.text("the front door to every network", TextColor.fromHexString(colors.muted)));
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
