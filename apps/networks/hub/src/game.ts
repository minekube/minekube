import * as Minekube from "@minekube/alchemy";
import { fromJava, Minestom, MinestomServer, toJava } from "@minekube/minestom";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Array, Clock, Effect, Layer, Option, Ref, Schedule, Semaphore, Stream, String } from "effect";
import { Subscription } from "effect/ui";
import { clock } from "./departures.ts";
import { Hall, viewDistance } from "./Hall.ts";
import {
  type Dialog as DialogName,
  Greet,
  Hub,
  HubMessage,
  type Issued,
  IssueLoginCode,
  LookUpDomain,
  LookUpNetworks,
  type Network,
  type Places,
  PlayerId,
  Prepare,
  Tell,
  Transfer,
  Welcome,
} from "./Hub.ts";
import * as Board from "./kit/Board.ts";
import { Dialog } from "./kit/Dialog.ts";
import { Key } from "./kit/Key.ts";
import * as Reveal from "./kit/Reveal.ts";
import { TabList } from "./kit/TabList.ts";
import { colors } from "./styles/brand.ts";
import { createCommand, helpDialog, loginDialog, type Networks, networksDialog } from "./styles/dialogs.ts";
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
// network like any other: this bundle, which alchemy.run.ts deploys onto a Minestom server of the network play.
// The stack imports this module too, to read the bundle: there `Java.type` gives inert classes (@minekube/alchemy
// installs them for the plan), so the lookups stay at the top, as everywhere.
const ClickEvent = Java.type("net.kyori.adventure.text.event.ClickEvent");
const Component = Java.type("net.kyori.adventure.text.Component");
const HoverEvent = Java.type("net.kyori.adventure.text.event.HoverEvent");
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

/**
 * What a revision leaves on a player for the next, which a deploy swaps in with the player still here (`Present`):
 * that it greeted them with their networks, and the login code it gave them, until when.
 */
const greetedTag = Tag.Boolean("minekube-hub-greeted");
const codeTag = Tag.String("minekube-hub-code");
const codeUntilTag = Tag.Long("minekube-hub-code-until");

const arrival = new Pos(spawn.x, spawn.y, spawn.z, spawn.yaw, spawn.pitch);

/** The Minekube API as this network's login server, where the hub is one: login codes, players' networks, the domain. */
type Login = Minekube.LoginServer["Service"];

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

/** The item in the hotbar of a player who linked their account: using it shows their networks. */
const networksItem = "minecraft:recovery_compass";

/** Where it sits, beside the key. */
const networksSlot = 5;

/** The item that shows a player their networks. */
const hotbarNetworks = () => {
  const material = Material.fromKey(networksItem);
  if (material === null) return undefined;
  return ItemStack.builder(material)
    .customName(Component.text("Your networks", NamedTextColor.WHITE).decoration(TextDecoration.ITALIC, false))
    .lore(Component.text("Use it to join one", NamedTextColor.GRAY).decoration(TextDecoration.ITALIC, false))
    .build();
};

/** An address as players type it: without the port where it is Minecraft's own. */
const shown = (address: { readonly host: string; readonly port: number }) => (address.port === 25565 ? address.host : `${address.host}:${address.port}`);

/** What a player's networks dialog shows, from what the Hub knows of where they can play. */
const networksOf = (places: Option.Option<Places>): Networks =>
  Option.match(places, {
    onNone: () => ({ _tag: "Looking" }),
    onSome: (known): Networks =>
      known._tag !== "Known"
        ? known
        : !known.linked
        ? { _tag: "Unlinked" }
        : {
          _tag: "Linked",
          networks: Array.map(known.networks, (network) => ({
            name: network.name,
            deployed: network.deployed,
            address: network.address === undefined ? undefined : shown(network.address),
          })),
          more: known.truncated,
        },
  });

/**
 * The chat line that greets a linked player with their networks, each a click away: `/join <network>`; `more` when
 * they own more than it names.
 */
const greeting = (name: string, networks: ReadonlyArray<Network>, more: boolean, login: boolean) => {
  const muted = TextColor.fromHexString(colors.muted);
  const orange = TextColor.fromHexString(colors.orange);
  const ink = TextColor.fromHexString(colors.ink);
  const start = login ? Component.text(`Logged in as ${name}. `, ink) : Component.empty();
  if (networks.length === 0) {
    return start
      .append(Component.text("You have no network yet: make one with ", muted))
      .append(Component.text("mk init", orange))
      .append(Component.text(", or ", muted))
      .append(
        Component.text(createCommand, orange)
          .clickEvent(ClickEvent.copyToClipboard(createCommand))
          .hoverEvent(HoverEvent.showText(Component.text("Click to copy"))),
      )
      .append(Component.text(" to play it here first.", muted));
  }
  const names = Array.map(networks, (network) =>
    Component.text(network.name, network.deployed ? orange : muted)
      .decoration(TextDecoration.UNDERLINED, network.deployed)
      .clickEvent(ClickEvent.runCommand(`/join ${network.name}`))
      .hoverEvent(HoverEvent.showText(Component.text(
        !network.deployed
          ? "Nothing deployed yet: run mk deploy in its project"
          : network.address === undefined
          ? `Join ${network.name}`
          : `Join ${shown(network.address)}`,
      ))));
  const list = Array.reduce(names, Component.empty(), (line, next, index) => (index === 0 ? line : line.append(Component.text(", ", muted))).append(next));
  const rest = more ? Component.text(", and more (mk network list)", muted) : Component.empty();
  return start.append(Component.text("Your networks: ", muted)).append(list).append(rest).append(Component.text(" - click to join", muted));
};

/** The key in the hotbar: using it asks for a login code. */
const hotbarKey = () => {
  const material = Material.fromKey(keyItem);
  if (material === null) return undefined;
  return ItemStack.builder(material)
    .customName(Component.text("Log in to mk", NamedTextColor.WHITE).decoration(TextDecoration.ITALIC, false))
    .lore(Component.text("Use it for a one-time code", NamedTextColor.GRAY).decoration(TextDecoration.ITALIC, false))
    .build();
};

/**
 * The blog's newest posts, from the website's sources as Vite read them when it built the bundle. Read when a view
 * first draws them, on the server: `import.meta.glob` is Vite's, and a stack that imports this module to plan it runs
 * none of it.
 */
let blogRead: ReturnType<typeof posts> | undefined;
const blog = () => (blogRead ??= posts(import.meta.glob<string>("../../../platform/website/src/content/docs/blog/*.md", { query: "?raw", import: "default", eager: true })));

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
type Where = ReadonlyArray<{ readonly player: PlayerId; readonly places: Places }>;

/** The hall's site, cleared: what an earlier design of the hub left in the world goes. */
const cleared = (h: H) => h.box.from(site.from.x, site.from.y, site.from.z).to(site.to.x, site.to.y, site.to.z).block("minecraft:air");

/** The tab list: who is here, and the blog's newest posts. */
const tabList = (h: H, online: Online) =>
  h.region(...TabList(h, { players: online, view: (parts) => hubTabList(h, parts, { posts: blog() }) }));

/**
 * The hub as players see it, drawn from the Hub's model: the hall on its cleared site, with the departure board and
 * the clock at the model's time, the login key where codes are given (`login`), the tab list, and each player's open
 * dialog. Displays are in the hub's world, the hall's. Each part is built again only when what it shows changes
 * (`h.lazy`, and the hall's own props): the clock's tick each second builds nothing.
 */
const HubGame = (login: Login | undefined) => {
  const key = (h: H) =>
    h.region(...Key(h, {
      at: places.key,
      player: playerOf,
      onUse: (player) => HubMessage.LoginRequested({ player }),
      view: (parts) => loginKey(h, parts),
    }));
  const dialogs = (h: H, open: Open, codes: ReadonlyArray<Issued>, loggingIn: ReadonlyArray<PlayerId>, where: Where) =>
    h.region(...Array.map(open, (opened) =>
      h.viewer.player(opened.player).key(opened.player).children(
        Dialog(h, {
          open: true,
          opened: opened.times,
          onClose: () => HubMessage.DialogClosed({ player: opened.player }),
          view: (parts) =>
            opened.dialog === "help"
              ? helpDialog(h, parts, { login: login !== undefined, posts: blog(), onLogin: () => HubMessage.LoginRequested({ player: opened.player }) })
              : opened.dialog === "networks"
              ? networksDialog(h, parts, {
                networks: networksOf(Option.map(Array.findFirst(where, (entry) => entry.player === opened.player), (entry) => entry.places)),
                onJoin: (network) => HubMessage.JoinRequested({ player: opened.player, network }),
                onLogin: () => HubMessage.LoginRequested({ player: opened.player }),
              })
              : loginDialog(h, parts, {
                code: Option.match(Array.findFirst(codes, (issued) => issued.player === opened.player), {
                  onNone: () => (loggingIn.includes(opened.player) ? { _tag: "Coming" as const } : { _tag: "Expired" as const }),
                  onSome: (issued) =>
                    loggingIn.includes(opened.player)
                      ? { _tag: "Coming" as const }
                      : { _tag: "Held" as const, code: issued.code, command: login?.command(issued.code) ?? "", until: clock(issued.expiresAt) },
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
        const player = fromJava("java.util.UUID", event.getPlayer().getUuid());
        const item = event.getItemStack().material().key().asString();
        return item === keyItem ? HubMessage.LoginRequested({ player }) : item === networksItem ? HubMessage.NetworksRequested({ player }) : undefined;
      }),
      Minestom.command("networks", (sender) =>
        sender instanceof Player ? HubMessage.NetworksRequested({ player: fromJava("java.util.UUID", sender.getUuid()) }) : undefined),
      // `/join <network>`, as the networks in the chat run it.
      Minestom.command("join", (sender, context) => {
        if (!(sender instanceof Player)) return undefined;
        const player = fromJava("java.util.UUID", sender.getUuid());
        const network = Option.getOrUndefined(Array.get(String.split(String.trim(context.getInput()), " "), 1));
        return network === undefined || network === "" ? HubMessage.NetworksRequested({ player }) : HubMessage.JoinRequested({ player, network });
      }),
      Minestom.command("login", (sender) =>
        sender instanceof Player ? HubMessage.LoginRequested({ player: fromJava("java.util.UUID", sender.getUuid()) }) : undefined),
      Minestom.command("help", (sender) =>
        sender instanceof Player ? HubMessage.HelpRequested({ player: fromJava("java.util.UUID", sender.getUuid()) }) : undefined),
    ],
    // The hall shows its own parts a task at first (`Reveal`); the rest is little.
    view: (h, model) =>
      h.region(
        h.lazy(cleared),
        Hall(h, { props: { board: model.board, time: model.time } }),
        login !== undefined && h.lazy(key),
        h.lazy(tabList, model.online),
        h.lazy(dialogs, model.open, model.codes, model.loggingIn, model.where),
      ),
  });
};

/** A line in the action bar, the hub's quiet voice. */
const hint = (text: string, color: net.kyori.adventure.text.format.NamedTextColor) => Component.text(text, color);

/** The API client, made on first use and kept: building it is cold code (`LookUpDomain`). */
type Api = Effect.Effect<Effect.Success<Login["api"]> | undefined>;

/** The hub's Commands, against Minestom and its world. */
const commands = (world: Instance, login: Login | undefined, api: Api) =>
  Layer.mergeAll(
    Prepare.toLayer(Effect.succeed(() =>
      Effect.sync(() => {
        world.setTime(time);
        world.defaultClock()?.pause();
        return HubMessage.Present({
          players: Array.map(Array.fromIterable(world.getPlayers()), (player) => ({
            player: fromJava("java.util.UUID", player.getUuid()),
            name: player.getUsername(),
            greeted: player.hasTag(greetedTag) && player.getTag(greetedTag),
            ...(player.hasTag(codeTag) && player.hasTag(codeUntilTag) ? { code: { code: player.getTag(codeTag), expiresAt: player.getTag(codeUntilTag) } } : {}),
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
          if (login === undefined) return;
          const key = hotbarKey();
          if (key !== undefined) {
            player.getInventory().setItemStack(4, key);
            player.setHeldItemSlot(4);
          }
        });
    })),
    IssueLoginCode.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player }) => Effect.flatMap(api, (api) => {
        if (api === undefined) return Effect.succeed(HubMessage.LoginFailed({ player, reason: "this server gives no login codes" }));
        // The name Mojang gave the player when they joined, which the code is for.
        const name = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", player))?.getUsername();
        if (name === undefined) return Effect.succeed(HubMessage.LoginFailed({ player, reason: "you left before the code came" }));
        return Effect.gen(function* () {
          const issued = yield* api.login.login({ payload: { id: player, name } });
          // Kept on the player, for the revision a deploy swaps in while they hold it (`Present`).
          yield* Effect.sync(() => {
            const online = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", player));
            online?.setTag(codeTag, issued.code);
            online?.setTag(codeUntilTag, issued.expiresAt);
          });
          return HubMessage.LoginIssued({ player, code: issued.code, expiresAt: issued.expiresAt });
        }).pipe(
          Effect.timeout("10 seconds"),
          Effect.catch((error) =>
            Effect.as(Effect.logWarning(`No login code for ${name}`, error), HubMessage.LoginFailed({ player, reason: "the Minekube API did not answer; try again" }))),
        );
      });
    })),
    networkLookups(api),
    Greet.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player: id, name, networks, truncated, login }) =>
        Effect.sync(() => {
          const player = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", id));
          if (player === null) return;
          player.setTag(greetedTag, true);
          player.sendMessage(greeting(name, networks, truncated, login));
          const item = hotbarNetworks();
          if (item !== undefined) player.getInventory().setItemStack(networksSlot, item);
        });
    })),
    Transfer.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player: id, network, address }) =>
        Effect.sync(() => {
          const player = process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", id));
          if (player === null) return;
          // The transfer gives no answer: a client that does not go still has the address.
          player.sendMessage(
            Component.text(`Joining ${network}... if nothing happens, join `, TextColor.fromHexString(colors.muted))
              .append(
                Component.text(shown(address), TextColor.fromHexString(colors.orange))
                  .clickEvent(ClickEvent.copyToClipboard(shown(address)))
                  .hoverEvent(HoverEvent.showText(Component.text("Click to copy"))),
              ),
          );
          player.getPlayerConnection().transfer(address.host, address.port);
        });
    })),
    Tell.toLayer(Effect.gen(function* () {
      const { process } = yield* MinestomServer;
      return ({ player, text }) =>
        Effect.sync(() => process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", player))?.sendActionBar(hint(text, NamedTextColor.RED)));
    })),
  );

/** `LookUpDomain` and `LookUpNetworks`, which share the domain the API names. */
const networkLookups = (api: Api) => Layer.unwrap(Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  // The domain the API's networks are under, `<network>.<domain>`, as `mk deploy` names where players join; asked
  // until the API says, then kept.
  const known = yield* Ref.make(Option.none<string>());
  const domain = Effect.gen(function* () {
    const kept = yield* Ref.get(known);
    const client = yield* api;
    if (Option.isSome(kept) || client === undefined) return kept;
    const said = yield* client.session.hub().pipe(
      Effect.map(({ domain }) => Option.fromUndefinedOr(domain)),
      Effect.tapError((error) => Effect.logWarning("No network domain from the Minekube API: the hub joins no network until it says", error)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    yield* Ref.set(known, said);
    return said;
  });
  // A few lookups at once, however many players a deploy finds or join together.
  const lookups = yield* Semaphore.make(4);
  return Layer.mergeAll(
    // After the start's task, which draws the hub: the client made in a task, the request in the next.
    LookUpDomain.toLayer(Effect.succeed(() => Effect.andThen(Reveal.nextTask, Effect.andThen(api, Effect.andThen(Reveal.nextTask, Effect.asVoid(domain)))))),
    LookUpNetworks.toLayer(Effect.succeed(({ player }) => Effect.flatMap(api, (api) => {
      if (api === undefined) return Effect.succeed(HubMessage.NetworksUnknown({ player, reason: "this server is no login server" }));
      return Effect.gen(function* () {
        // Players reach a network on the port they reached the hub by: the relay's, 25565 on Minekube.
        const port = yield* Effect.sync(() =>
          process.connection().getOnlinePlayerByUuid(toJava("java.util.UUID", player))?.getPlayerConnection().getServerPort());
        const found = yield* api.login.player({ params: { player } });
        const under = yield* domain;
        return HubMessage.NetworksFound({
          player,
          linked: found.linked,
          networks: Array.map(found.networks, ({ name, deployed }) =>
            Option.isSome(under) && port !== undefined ? { name, deployed, address: { host: `${name}.${under.value}`, port } } : { name, deployed }),
          truncated: found.truncated,
        });
      }).pipe(
        Effect.timeout("4 seconds"),
        lookups.withPermits(1),
        // Whatever went wrong, the Hub hears an answer, so it asks for the player again.
        Effect.catchCause((cause) =>
          Effect.as(Effect.logWarning("No networks from the Minekube API", cause), HubMessage.NetworksUnknown({ player, reason: "the Minekube API did not answer" }))),
      );
    }))),
  );
}));

/** The hub on the server: the world, the hall and the players in it, with its login server where it has one. */
const run = (login: Login | undefined) => Effect.gen(function* () {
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
  const api = yield* Effect.cached(login?.api ?? Effect.undefined);
  return yield* WorldSurface.mount(world, HubGame(login), {}, { load: false, slice: 40 }).pipe(Effect.provide(commands(world, login, api)));
});

/**
 * The hub, on any Minestom server: what it needs, then what runs. It needs the Minekube API as its network's login
 * server (`Minekube.LoginServer`, where it has one: without, it runs and gives no codes, as for a bot's test) and
 * names no network or server, so another network can run it too. `ServerHost.run` is Alchemy's: the program runs as
 * long as the bundle is loaded.
 */
export const HubProgram = Effect.gen(function* () {
  const login = yield* Effect.serviceOption(Minekube.LoginServer);
  const host = yield* ServerHost;
  yield* host.run(run(Option.getOrUndefined(login)));
});

/**
 * The hub as Minekube deploys it, with the login server it is given. `Minekube.LoginServerToken` is a binding:
 * deployed, it asks that the network the hub goes to holds the login server role, and lets that network's servers
 * use it (in place of HubTrust, the token file and MINEKUBE_LOGIN_*); on the server, the API's client with the
 * server's own instance token, and how players type `mk login`. alchemy.run.ts places it.
 */
export default class HubBundle extends Minekube.Minestom.Bundle<HubBundle>()(
  "hub",
  { main: import.meta.url },
  HubProgram.pipe(Effect.provide(Minekube.LoginServerToken)),
) {}
