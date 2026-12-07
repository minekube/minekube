import { fromJava, Jvm, Minestom, MinestomServer, toJava } from "@minekube/minestom";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { Array, Clock, Effect, Layer, Option, Schedule, Stream, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Subscription } from "effect/ui";
import { clock } from "./departures.ts";
import { Hall, viewDistance } from "./Hall.ts";
import { type Dialog as DialogName, Hub, HubMessage, type Issued, IssueLoginCode, PlayerId, Prepare, Tell, Welcome } from "./Hub.ts";
import { Files, Path, System } from "./jdk.ts";
import * as Board from "./kit/Board.ts";
import { Dialog } from "./kit/Dialog.ts";
import { Key } from "./kit/Key.ts";
import * as Reveal from "./kit/Reveal.ts";
import { TabList } from "./kit/TabList.ts";
import { colors } from "./styles/brand.ts";
import { helpDialog, loginDialog } from "./styles/dialogs.ts";
import { keyItem, loginKey } from "./styles/key.ts";
import { hubTabList } from "./styles/tabList.ts";
import { posts } from "./Website.ts";
import type * as Scene from "./scene/minestom.ts";
import type * as Place from "./world/Place.ts";
import * as WorldSurface from "./world/minestom.ts";
import { chunks, fallen, site, spawn, time } from "./World.ts";

// The hub's server half: it makes the world World.ts describes, puts players into it, turns Minestom events,
// /login and /help into Hub messages, draws the Hub's model in the hall (`Hall.ts`) with the headless pieces of `kit/`
// in the look of `styles/`, and runs the Hub's Commands against Minestom and the Minekube API. The hub is a Minekube
// network like any other: this bundle on Minestom with the Minekube runtime (infra/src/Hub.ts).
const Component = Java.type("net.kyori.adventure.text.Component");
const ItemStack = Java.type("net.minestom.server.item.ItemStack");
const GameMode = Java.type("net.minestom.server.entity.GameMode");
const Material = Java.type("net.minestom.server.item.Material");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Player = Java.type("net.minestom.server.entity.Player");
const Pos = Java.type("net.minestom.server.coordinate.Pos");
const Status = Java.type("net.minestom.server.ping.Status");
const Tag = Java.type("net.minestom.server.tag.Tag");
const TextColor = Java.type("net.kyori.adventure.text.format.TextColor");
const TextDecoration = Java.type("net.kyori.adventure.text.format.TextDecoration");
const Title = Java.type("net.kyori.adventure.title.Title");

type Instance = net.minestom.server.instance.Instance;

/** Marks the world the hub made, to find it again after a swap. */
const hub = Tag.String("minekube-hub");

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

/**
 * The hub's world: the instance an earlier revision made, else a new one, with the site's chunks loaded here and
 * nowhere else (no chunk loads as players walk), before the hall is shown in it: its displays stand only in loaded
 * chunks. The hall's view draws its blocks (`world/minestom.ts`), clearing what an earlier design left.
 */
const hubWorld = Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  const instances = process.instance();
  const found = Array.findFirst(Array.fromIterable(instances.getInstances()), (instance) => instance.getTag(hub) === "world");
  const world: Instance = Option.getOrElse(found, () => {
    const created = instances.createInstanceContainer();
    created.setTag(hub, "world");
    created.enableAutoChunkLoad(false);
    return created;
  });
  // Light as the client computes it, so the vault's ribs cast shade; made without the bundle's thread.
  world.setChunkSupplier(WorldSurface.lightingChunks);
  // From the arrival the whole nave, to the board on the end wall.
  world.viewDistance(Math.max(world.viewDistance(), viewDistance));
  const failed = yield* WorldSurface.loadChunks(world, chunks);
  if (failed.length > 0) return yield* Effect.die(`The hub's world could not load chunks ${Array.join(Array.map(failed, ([x, z]) => `${x}, ${z}`), "; ")}`);
  return world;
});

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

/** Where things stand in the hall, facing the arrival; the board, the logo and the name are the hall's own. */
const places = {
  /** The login key, to the left of the arrival and low, out of the view down the nave. */
  key: { x: spawn.x - 2.5, y: spawn.y + 1.1, z: spawn.z - 4 },
} as const;

/** The player of a view's event, as the Hub names players. */
const playerOf = (id: string) => PlayerId.make(id);

type H = Place.H<typeof HubMessage.Type, Scene.Platform>;
type Online = ReadonlyArray<{ readonly player: PlayerId; readonly name: string }>;
type Open = ReadonlyArray<{ readonly player: PlayerId; readonly dialog: DialogName; readonly times: number }>;

/** The hall's site, cleared: what an earlier design of the hub left in the world goes. */
const cleared = (h: H) => h.box.from(site.from.x, site.from.y, site.from.z).to(site.to.x, site.to.y, site.to.z).block("minecraft:air");

/** The tab list: who is here, and the blog's newest posts. */
const tabList = (h: H, time: string, online: Online) =>
  h.region(...TabList(h, { players: online, view: (parts) => hubTabList(h, parts, { posts: blog, time }) }));

/**
 * The hub as players see it, drawn from the Hub's model: the hall on its cleared site, with the departure board and
 * the clock at the model's time, the login key where codes are given (`login`), the tab list, and each player's open
 * dialog. Displays are in the hub's world, the hall's. Each part is built again only when what it shows changes
 * (`h.lazy`, and the hall's own props): the clock's tick each second builds nothing.
 */
const HubGame = (login: boolean) => {
  const key = (h: H) =>
    h.region(...Key(h, {
      at: places.key,
      player: playerOf,
      onUse: (player) => HubMessage.LoginRequested({ player }),
      view: (parts) => loginKey(h, parts),
    }));
  const dialogs = (h: H, open: Open, codes: ReadonlyArray<Issued>, loggingIn: ReadonlyArray<PlayerId>) =>
    h.region(...Array.map(open, (opened) =>
      h.viewer.player(opened.player).key(opened.player).children(
        Dialog(h, {
          open: true,
          opened: opened.times,
          onClose: () => HubMessage.DialogClosed({ player: opened.player }),
          view: (parts) =>
            opened.dialog === "help"
              ? helpDialog(h, parts, { login, posts: blog, onLogin: () => HubMessage.LoginRequested({ player: opened.player }) })
              : loginDialog(h, parts, {
                code: Option.match(Array.findFirst(codes, (issued) => issued.player === opened.player), {
                  onNone: () => (loggingIn.includes(opened.player) ? { _tag: "Coming" as const } : { _tag: "Expired" as const }),
                  onSome: (issued) =>
                    loggingIn.includes(opened.player)
                      ? { _tag: "Coming" as const }
                      : { _tag: "Held" as const, code: issued.code, command: loginCommand(issued.code), until: clock(issued.expiresAt) },
                }),
                onNewCode: () => HubMessage.NewCodeRequested({ player: opened.player }),
              }),
        }),
      )));
  return WorldSurface.component(Hub).make({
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
    view: (h, model) => {
      // A part a task at first (`Reveal`), as the hall's own parts: each is cold code on a fresh server.
      const parts = [
        () => h.lazy(cleared),
        () => Hall(h, { props: { board: model.board, time: model.time } }),
        () => login && h.lazy(key),
        () => h.lazy(tabList, model.time, model.online),
        () => h.lazy(dialogs, model.open, model.codes, model.loggingIn),
      ];
      return Reveal.Reveal(h, { props: { count: parts.length }, view: ({ shown }) => h.region(...Array.map(Array.take(parts, shown), (part) => part())) });
    },
  });
};

/** A line in the action bar, the hub's quiet voice. */
const hint = (text: string, color: net.kyori.adventure.text.format.NamedTextColor) => Component.text(text, color);

/** The hub's Commands, against Minestom and its world. */
const commands = (world: Instance) =>
  Layer.mergeAll(
    Prepare.toLayer(Effect.succeed(() =>
      Effect.sync(() => {
        world.setTime(time);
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
  // Every player arrives at the south end of the nave.
  yield* Minestom.on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", (event) =>
    Effect.sync(() => {
      event.setSpawningInstance(world);
      event.getPlayer().setRespawnPoint(arrival);
    }));
  // The key stays in the hotbar.
  yield* Minestom.on("net.minestom.server.event.item.ItemDropEvent", (event) => Effect.sync(() => event.setCancelled(true)));
  // Who falls out of the hall comes back to the arrival.
  yield* Effect.forkScoped(
    Effect.sync(() => {
      for (const player of Array.fromIterable(world.getPlayers())) if (player.getPosition().y() < fallen) player.teleport(arrival);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Bringing players back from the void failed", cause)),
      Effect.repeat(Schedule.spaced("250 millis")),
    ),
  );
  // The site's chunks are loaded already, and every block of the hub is in them (World.ts): the surface loads none.
  // Mounting starts in a task of its own, after what waited while the chunks loaded.
  yield* Reveal.nextTask;
  return yield* WorldSurface.mount(world, HubGame(loginServer() !== undefined), {}, { load: false, slice: 40 }).pipe(Effect.provide(commands(world)));
}));
