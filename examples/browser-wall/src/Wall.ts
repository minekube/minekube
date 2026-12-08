import { fromJava, Paper, PaperServer, toJava } from "@minekube/paper";
import { Array, Context, Effect, Layer, Stream } from "effect";
import { Socket } from "effect/socket";
import * as Browser from "./Browser.ts";
import {
  addressed,
  AskAddress,
  browsed,
  browseSuggestions,
  BrowserWall,
  BuildWall,
  Click,
  Go,
  height,
  Navigate,
  Scroll,
  ShowPage,
  shownAddress,
  Tell,
  WallMessage,
  width,
} from "./BrowserWall.ts";
import { pageUrl } from "./page.ts";
import { aim, Screen } from "./Screen.ts";

// The server half: Paper events become BrowserWall messages, and its Commands call Paper and the browser.
const Component = Java.type("net.kyori.adventure.text.Component");
const EquipmentSlot = Java.type("org.bukkit.inventory.EquipmentSlot");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Player = Java.type("org.bukkit.entity.Player");
const PlayerGameConnection = Java.type("io.papermc.paper.connection.PlayerGameConnection");
const Key = Java.type("net.kyori.adventure.key.Key");
const JavaList = Java.type("java.util.List");
const Dialog = Java.type("io.papermc.paper.dialog.Dialog");
const DialogBase = Java.type("io.papermc.paper.registry.data.dialog.DialogBase");
const DialogInput = Java.type("io.papermc.paper.registry.data.dialog.input.DialogInput");
const DialogType = Java.type("io.papermc.paper.registry.data.dialog.type.DialogType");
const ActionButton = Java.type("io.papermc.paper.registry.data.dialog.ActionButton");
const DialogAction = Java.type("io.papermc.paper.registry.data.dialog.action.DialogAction");

/** Kitesurf's CDP endpoint: `docker run -d --name minekube-kitesurf --restart unless-stopped -p 127.0.0.1:8787:8787 ghcr.io/cloudflare/kitesurf:2026.12.2`. */
export const kitesurf = "ws://127.0.0.1:8787/devtools/browser";

/** Why a page went away, as its player reads it; the log has the browser's own words. */
const lostReason = (error: Browser.BrowserError) =>
  error.method === "connect" ? "the browser cannot be reached" : error.method === "connection" ? "the browser stopped" : "the browser failed";

const PlayerId = (player: org.bukkit.entity.Player) => fromJava("java.util.UUID", player.getUniqueId());

/** What the address dialog's Open button sends back, with the address field's text as `url`. */
const openAddress = Key.key("browser_wall", "open");

/** Paper's dialog for typing an address, `address` in its field to start with. */
const addressDialog = (address: string) =>
  Dialog.create((factory) =>
    factory.empty()
      .base(
        DialogBase.builder(Component.text("Open a page"))
          .inputs(JavaList.of(DialogInput.text("url", Component.text("Address")).initial(address).maxLength(2048).width(400).build()))
          .build(),
      )
      .type(DialogType.confirmation(
        ActionButton.create(Component.text("Open"), null, 100, DialogAction.customClick(openAddress, null)),
        ActionButton.create(Component.text("Cancel"), null, 100, null),
      ))
  );

const WallGame = Paper.component(BrowserWall).make({
  subscriptions: ($) => {
    const placement = $.model.wall;
    return [
      Paper.event("org.bukkit.event.player.PlayerJoinEvent", (event) =>
        WallMessage.Joined({ player: PlayerId(event.getPlayer()), name: event.getPlayer().getName() })),
      Paper.event("org.bukkit.event.player.PlayerQuitEvent", (event) => WallMessage.Left({ player: PlayerId(event.getPlayer()) })),
      placement !== null && Paper.event("io.papermc.paper.event.player.PlayerArmSwingEvent", (event) => {
        if (event.getHand() !== EquipmentSlot.HAND) return undefined;
        const at = aim(event.getPlayer(), placement);
        return at === undefined ? undefined : WallMessage.Pressed({ player: PlayerId(event.getPlayer()), at });
      }),
      placement !== null && Paper.event("org.bukkit.event.player.PlayerItemHeldEvent", (event) => {
        const at = aim(event.getPlayer(), placement);
        if (at === undefined) return undefined;
        return WallMessage.ChangedSlot({ player: PlayerId(event.getPlayer()), from: event.getPreviousSlot(), to: event.getNewSlot(), at });
      }),
      Paper.event("io.papermc.paper.event.player.PlayerCustomClickEvent", (event) => {
        const connection = event.getCommonConnection();
        const typed = event.getDialogResponseView()?.getText("url");
        if (event.getIdentifier().asString() !== openAddress.asString() || !(connection instanceof PlayerGameConnection) || typed == null) return undefined;
        return WallMessage.Browsed({ player: PlayerId(connection.getPlayer()), url: addressed(typed) });
      }),
      Paper.command("browse", (sender, args) =>
        sender instanceof Player ? WallMessage.Browsed({ player: PlayerId(sender), url: browsed(args) }) : undefined, {
        description: "Opens a web page on the wall, for you alone",
        usage: "/browse <url>",
        suggest: (_, args) => browseSuggestions(args),
      }),
    ];
  },
});

/** The open page of each viewer, by player id, for their clicks, scrolls and navigations. */
class Pages extends Context.Service<Pages, Map<string, Browser.Page>>()("@minekube/example-browser-wall/Wall/Pages") {
  static readonly layer = Layer.sync(Pages, () => new Map());
}

const online = (server: org.bukkit.Server, id: Parameters<typeof toJava<"java.util.UUID">>[1]) => {
  const player = server.getPlayer(toJava("java.util.UUID", id));
  return player === null || !player.isOnline() ? undefined : player;
};

/** The Commands of the wall, its viewers' pages in the browser at the CDP `endpoint`. */
const commands = (endpoint: string) => Layer.mergeAll(
  BuildWall.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    const screen = yield* Screen;
    return () =>
      Effect.map(screen.build, (wall) =>
        WallMessage.BuiltWall({
          wall,
          online: Array.map(Java.from(server.getOnlinePlayers()), (player) => ({ player: PlayerId(player), name: player.getName() })),
        }));
  })),
  ShowPage.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    const screen = yield* Screen;
    const pages = yield* Pages;
    return ({ player: id, name, url }) => {
      const player = online(server, id);
      if (player === undefined) return Effect.succeed(WallMessage.LostPage({ player: id, reason: "offline" }));
      return Effect.gen(function* () {
        yield* screen.attach(player);
        const target = yield* pageUrl(url, name);
        const page = yield* Browser.open(endpoint, target, width, height);
        yield* Effect.acquireRelease(Effect.sync(() => pages.set(id, page)), () => Effect.sync(() => pages.delete(id)));
        // The toolbar follows the page wherever it goes, by a link, the address bar or the history.
        const toolbar = Effect.flatMap(page.history, ({ url, title, back, forward }) =>
          screen.toolbar(player, { title, address: shownAddress(url), back, forward }));
        yield* toolbar;
        yield* page.updates.pipe(Stream.runForEach((update) =>
          update._tag === "Frame" ? Effect.andThen(screen.draw(player, update.png), update.ack) : toolbar
        ));
        return WallMessage.LostPage({ player: id, reason: "the page closed" });
      }).pipe(
        Effect.scoped,
        Effect.catchTag("BrowserError", (error) =>
          Effect.logWarning(`${name}'s page went away: ${error.method}: ${error.message}`).pipe(
            Effect.andThen(screen.lost(player, lostReason(error))),
            Effect.as(WallMessage.LostPage({ player: id, reason: lostReason(error) })),
          )),
        Effect.provide(Socket.layerWebSocketConstructorGlobal),
      );
    };
  })),
  Click.toLayer(Effect.gen(function* () {
    const pages = yield* Pages;
    return ({ player, at }) => pages.get(player)?.click(at.x, at.y).pipe(Effect.ignore) ?? Effect.void;
  })),
  Scroll.toLayer(Effect.gen(function* () {
    const pages = yield* Pages;
    return ({ player, at, deltaY }) => pages.get(player)?.scroll(at.x, at.y, deltaY).pipe(Effect.ignore) ?? Effect.void;
  })),
  Navigate.toLayer(Effect.gen(function* () {
    const pages = yield* Pages;
    return ({ player, name, url }) =>
      Effect.flatMap(pageUrl(url, name), (target) => pages.get(player)?.navigate(target).pipe(Effect.ignore) ?? Effect.void);
  })),
  Go.toLayer(Effect.gen(function* () {
    const pages = yield* Pages;
    return ({ player, to }) => pages.get(player)?.go(to).pipe(Effect.ignore) ?? Effect.void;
  })),
  AskAddress.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    const pages = yield* Pages;
    return ({ player: id }) => {
      const player = online(server, id);
      const page = pages.get(id);
      if (player === undefined || page === undefined) return Effect.void;
      return page.history.pipe(
        Effect.map(({ url }) => shownAddress(url)),
        Effect.orElseSucceed(() => ""),
        Effect.flatMap((address) => Effect.sync(() => player.showDialog(addressDialog(address)))),
      );
    };
  })),
  Tell.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player, text }) =>
      Effect.sync(() => online(server, player)?.sendMessage(Component.text(text, NamedTextColor.AQUA)));
  })),
).pipe(Layer.provide(Layer.mergeAll(Screen.layer, Pages.layer)));

/** What runs on the server: the wall, its pages in the browser at the CDP `endpoint`. */
export const wall = (endpoint: string) => Paper.mount(WallGame, {}).pipe(Effect.provide(commands(endpoint)));

/**
 * The wall as a bundle of its own, for a test whose browser is elsewhere (`test/outage`). Written here and not in
 * game.ts, which declares the bundle for the stack and so imports `@minekube/alchemy`, which no bundle contains.
 */
export const make = (endpoint: string) => Paper.make(wall(endpoint));
