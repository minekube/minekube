import { fromJava, Game, Minecraft, Paper, toJava } from "@minekube/games";
import { Array, Context, Effect, Layer, Stream } from "effect";
import { Socket } from "effect/socket";
import { View } from "effect/ui";
import * as Browser from "./Browser.ts";
import { browsed, browseSuggestions, BrowserWall, BuildWall, Click, height, Scroll, ShowPage, Tell, WallMessage, width } from "./BrowserWall.ts";
import { pageUrl } from "./page.ts";
import { aim, Screen } from "./Screen.ts";

// The server half: Paper events become BrowserWall messages, and its Commands call Paper and the browser.
const Component = Java.type("net.kyori.adventure.text.Component");
const EquipmentSlot = Java.type("org.bukkit.inventory.EquipmentSlot");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Player = Java.type("org.bukkit.entity.Player");

/** Kitesurf's CDP endpoint: `docker run -d --name minekube-kitesurf --restart unless-stopped -p 127.0.0.1:8787:8787 ghcr.io/cloudflare/kitesurf:2026.12.2`. */
const endpoint = "ws://127.0.0.1:8787/devtools/browser";

const PlayerId = (player: org.bukkit.entity.Player) => fromJava("java.util.UUID", player.getUniqueId());

const WallGame = Minecraft.component(BrowserWall).make({
  subscriptions: ($) => {
    const placement = $.model.wall;
    return [
      Game.event("org.bukkit.event.player.PlayerJoinEvent", (event) =>
        WallMessage.Joined({ player: PlayerId(event.getPlayer()), name: event.getPlayer().getName() })),
      Game.event("org.bukkit.event.player.PlayerQuitEvent", (event) => WallMessage.Left({ player: PlayerId(event.getPlayer()) })),
      placement !== null && Game.event("io.papermc.paper.event.player.PlayerArmSwingEvent", (event) => {
        if (event.getHand() !== EquipmentSlot.HAND) return undefined;
        const at = aim(event.getPlayer(), placement);
        return at === undefined ? undefined : WallMessage.Pressed({ player: PlayerId(event.getPlayer()), at });
      }),
      placement !== null && Game.event("org.bukkit.event.player.PlayerItemHeldEvent", (event) => {
        const at = aim(event.getPlayer(), placement);
        if (at === undefined) return undefined;
        return WallMessage.ChangedSlot({ player: PlayerId(event.getPlayer()), from: event.getPreviousSlot(), to: event.getNewSlot(), at });
      }),
      Game.command("browse", (sender, args) =>
        sender instanceof Player ? WallMessage.Browsed({ player: PlayerId(sender), url: browsed(args) }) : undefined, {
        description: "Opens a web page on the wall, for you alone",
        usage: "/browse <url>",
        suggest: (_, args) => browseSuggestions(args),
      }),
    ];
  },
  view: () => View.text(""),
});

/** The open page of each viewer, by player id, for their clicks and scrolls. */
class Pages extends Context.Service<Pages, Map<string, Browser.Page>>()("@minekube/example-browser-wall/game/Pages") {
  static readonly layer = Layer.sync(Pages, () => new Map());
}

const online = (server: org.bukkit.Server, id: Parameters<typeof toJava<"java.util.UUID">>[1]) => {
  const player = server.getPlayer(toJava("java.util.UUID", id));
  return player === null || !player.isOnline() ? undefined : player;
};

const Commands = Layer.mergeAll(
  BuildWall.toLayer(Effect.gen(function* () {
    const { server } = yield* Paper;
    const screen = yield* Screen;
    return () =>
      Effect.map(screen.build, (wall) =>
        WallMessage.BuiltWall({
          wall,
          online: Array.map(Java.from(server.getOnlinePlayers()), (player) => ({ player: PlayerId(player), name: player.getName() })),
        }));
  })),
  ShowPage.toLayer(Effect.gen(function* () {
    const { server } = yield* Paper;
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
        yield* page.frames.pipe(Stream.runForEach((frame) => Effect.andThen(screen.draw(player, frame.png), frame.ack)));
        return WallMessage.LostPage({ player: id, reason: "the page closed" });
      }).pipe(
        Effect.scoped,
        Effect.catchTag("BrowserError", (error) =>
          Effect.as(screen.lost(player), WallMessage.LostPage({ player: id, reason: `${error.method}: ${error.message}` }))),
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
  Tell.toLayer(Effect.gen(function* () {
    const { server } = yield* Paper;
    return ({ player, text }) =>
      Effect.sync(() => online(server, player)?.sendMessage(Component.text(text, NamedTextColor.AQUA)));
  })),
).pipe(Layer.provide(Layer.mergeAll(Screen.layer, Pages.layer)));

export default Game.make(Game.mount(WallGame, {}).pipe(Effect.provide(Commands)));
