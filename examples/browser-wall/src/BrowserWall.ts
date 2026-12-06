import { Schemas } from "@minekube/paper-types/schemas";
import { Array, Record, Schema, String } from "effect";
import { Command, Component, UiSchema } from "effect/ui";

// The rules of the browser wall, with no server in sight: this module imports no Java, so Stories and replays
// run in Bun. A wall of maps in item frames shows a browser: a toolbar with back, forward, reload and the address
// on the top row of maps, the page below. Every player looking at it sees and drives a browser of their own. Players are what Paper identifies them by, `Player.getUniqueId()`, in its generated data form.
const PlayerId = Schemas["java.util.UUID"];

/** One map is 128 by 128 pixels. */
export const tileSize = 128;
/**
 * Map pixels per page pixel, across and down: a page pixel is 2 by 2 map pixels, so text is as big on the wall as
 * on a desktop screen. From the middle of the room a map pixel is less than a pixel of the player's screen, so a
 * page as sharp as the maps would only make its text too small to read.
 */
export const scale = 2;
/** Page pixels per map, across and down. */
export const pagePixelsPerTile = tileSize / scale;
/** The wall is `columns` by `rows` maps, 16 by 9 blocks like a cinema screen. */
export const grid = { columns: 16, rows: 9 } as const;
/** The wall in page pixels, toolbar and page: 1024 by 576. A pixel on the wall is one of these. */
export const wall = { width: grid.columns * pagePixelsPerTile, height: grid.rows * pagePixelsPerTile } as const;

/**
 * The toolbar fills the top row of maps, in wall pixels: a tab with the page's title above the address bar, which
 * holds the back, forward and reload buttons and the address field.
 */
export const toolbar = {
  rows: 1,
  height: pagePixelsPerTile,
  /** The tab strip's height: the address bar is below it. */
  tabs: 22,
  back: { x: 6, width: 30 },
  forward: { x: 38, width: 30 },
  reload: { x: 70, width: 30 },
  address: { x: 108, width: wall.width - 108 - 8 },
} as const;

/** The page, below the toolbar: 1024 by 512 pixels. */
export const width = wall.width;
export const height = wall.height - toolbar.height;

/** Pixels the page scrolls for one hotbar slot. */
export const scrollStep = 64;

/** The page every viewer starts on: `home` is the wall's own test page, anything else a URL. */
export const home = "home";

export const Pixel = Schema.Struct({ x: Schema.Int, y: Schema.Int });
export type Pixel = typeof Pixel.Type;

/** The direction the maps face, toward the players looking at them, as Paper's `BlockFace` names it. */
export const Facing = Schema.Literals(["NORTH", "EAST", "SOUTH", "WEST"]);
export type Facing = typeof Facing.Type;

export interface Point {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Where the wall stands: the block of its top left map, and the way the maps face. */
export const Placement = Schema.Struct({
  facing: Facing,
  topLeft: Schema.Struct({ x: Schema.Int, y: Schema.Int, z: Schema.Int }),
});
export type Placement = typeof Placement.Type;

/** The horizontal direction to a viewer's right when they face a wall whose maps face `facing`. */
export const rightOf: Record.ReadonlyRecord<Facing, { readonly x: number; readonly z: number }> = {
  SOUTH: { x: 1, z: 0 },
  NORTH: { x: -1, z: 0 },
  EAST: { x: 0, z: -1 },
  WEST: { x: 0, z: 1 },
};

/**
 * The wall pixel at `hit`, a point on the wall's surface, for a wall facing `facing` whose top left corner, as a
 * viewer sees it, is `corner`. Undefined off the wall.
 */
export const pixelOnWall = (facing: Facing, corner: Point, hit: Point): Pixel | undefined => {
  const right = rightOf[facing];
  const x = Math.floor(((hit.x - corner.x) * right.x + (hit.z - corner.z) * right.z) * pagePixelsPerTile);
  const y = Math.floor((corner.y - hit.y) * pagePixelsPerTile);
  return x >= 0 && x < wall.width && y >= 0 && y < wall.height ? { x, y } : undefined;
};

/** What a wall pixel is: a control of the toolbar, a pixel of the page, or nothing to press. */
export type Target =
  | { readonly _tag: "Back" | "Forward" | "Reload" | "Address" | "Nothing" }
  | { readonly _tag: "Page"; readonly at: Pixel };

const within = (x: number, area: { readonly x: number; readonly width: number }) => x >= area.x && x < area.x + area.width;

export const targetOf = (at: Pixel): Target => {
  if (at.y >= toolbar.height) return { _tag: "Page", at: { x: at.x, y: at.y - toolbar.height } };
  if (at.y < toolbar.tabs) return { _tag: "Nothing" };
  if (within(at.x, toolbar.back)) return { _tag: "Back" };
  if (within(at.x, toolbar.forward)) return { _tag: "Forward" };
  if (within(at.x, toolbar.reload)) return { _tag: "Reload" };
  if (within(at.x, toolbar.address)) return { _tag: "Address" };
  return { _tag: "Nothing" };
};

/** The wall pixel of page pixel `at`. */
export const onWall = (at: Pixel): Pixel => ({ x: at.x, y: at.y + toolbar.height });

/** The point at the middle of wall pixel `pixel`, `depth` blocks in front of the wall's top left corner `corner`. */
export const pointOnWall = (facing: Facing, corner: Point, pixel: Pixel, depth: number): Point => {
  const right = rightOf[facing];
  const along = (pixel.x + 0.5) / pagePixelsPerTile;
  return {
    x: corner.x + right.x * along - right.z * depth,
    y: corner.y - (pixel.y + 0.5) / pagePixelsPerTile,
    z: corner.z + right.z * along + right.x * depth,
  };
};

/** The block of map `index` (row by row from the top left), from the block of the top left map. */
export const tileBlock = (facing: Facing, topLeft: Point, index: number): Point => {
  const right = rightOf[facing];
  const column = index % grid.columns;
  const row = Math.floor(index / grid.columns);
  return { x: topLeft.x + right.x * column, y: topLeft.y - row, z: topLeft.z + right.z * column };
};

/** The top left corner of the wall's surface, from the block of the top left map. */
export const cornerOf = (facing: Facing, topLeft: Point): Point => {
  const right = rightOf[facing];
  return { x: topLeft.x + 0.5 - right.x * 0.5, y: topLeft.y + 1, z: topLeft.z + 0.5 - right.z * 0.5 };
};

/**
 * Hotbar slots `from` to `to` as scroll steps: the short way round the nine slots, so 8 to 0 is one step down and
 * 0 to 8 one up, as the mouse wheel moves them. Number keys that jump further count as the shorter way too.
 */
export const scrollSteps = (from: number, to: number): number => {
  const steps = (((to - from) % 9) + 9) % 9;
  return steps > 4 ? steps - 9 : steps;
};

/** What a player is told when they join, when their page is gone, and when they ask for something that is no page. */
export const help = "Look at the wall: left-click to click, change your hotbar slot to scroll, click the address bar or /browse <url> to open a page.";
export const lostText = (reason: string) => `The page went away (${reason}). Left-click the wall to open it again.`;
export const notAPage = (url: string) => `Not a page: ${url}. Try /browse https://example.com or /browse home.`;

/** The page `/browse` asks for with `args`: the wall's page without any, else what was typed. */
export const browsed = (args: ReadonlyArray<string>): string => (args.length === 0 ? home : Array.join(args, " "));

/** What `/browse` suggests while `args` are typed, the last one partly: a start for its one argument. */
export const browseSuggestions = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args.length > 1 ? [] : Array.filter([home, "https://"], String.startsWith(args[0] ?? ""));

/**
 * The page an address typed into the address bar asks for, as a browser reads it: the wall's page when it is empty
 * or `home`, a host such as `example.com` over HTTPS, anything else as typed.
 */
export const addressed = (typed: string): string => {
  const address = String.trim(typed);
  if (address === "" || address === home) return home;
  if (/^[a-z][a-z0-9+.-]*:/i.test(address)) return address;
  return /^[^\s/]+\.[^\s/]+(\/\S*)?$/.test(address) ? `https://${address}` : address;
};

/** The address the toolbar shows for `url`: `home` for the wall's own page, which is a `data:` URL. */
export const shownAddress = (url: string): string => (String.startsWith("data:")(url) ? home : url);

/** Whether a player may open `url`: the wall's page, or a web page over HTTP(S). */
export const isPageUrl = (url: string): boolean => url === home || /^https?:\/\/[^\s]+$/.test(url);

const Viewer = Schema.Struct({
  name: Schema.String,
  /** What the viewer's wall shows: their page, or, once it was lost, the colours that say so. */
  page: Schema.Literals(["showing", "lost"]),
  url: Schema.String,
});

const Online = Schema.Struct({ player: PlayerId, name: Schema.String });

export const WallMessage = UiSchema.TaggedEnum({
  /** The wall stands at `wall`; `online` are the players already on the server. */
  BuiltWall: { wall: Placement, online: Schema.Array(Online) },
  Joined: { player: PlayerId, name: Schema.String },
  Left: { player: PlayerId },
  /** A player clicked while aiming at `at` on the wall. */
  Pressed: { player: PlayerId, at: Pixel },
  /** A player moved their hotbar selection while aiming at `at` on the wall. */
  ChangedSlot: { player: PlayerId, from: Schema.Int, to: Schema.Int, at: Pixel },
  /** A player asked for another page: with `/browse`, or in the address field. */
  Browsed: { player: PlayerId, url: Schema.String },
  /** A player's page broke off, such as when the browser went away. */
  LostPage: { player: PlayerId, reason: Schema.String },
});

/** Puts up the wall next to spawn, reusing the maps of a wall already there, and reports who is online. */
export class BuildWall extends Command.Service<BuildWall>()("browser-wall/BuildWall", { success: WallMessage }) {}

/**
 * Opens `url` for one player in a browser context of their own and shows it on their wall until interrupted, then
 * closes the context. Fails with `LostPage` when the page breaks off.
 */
export class ShowPage extends Command.Service<ShowPage>()("browser-wall/ShowPage", {
  args: { player: PlayerId, name: Schema.String, url: Schema.String },
  success: WallMessage,
  group: ["player"],
  mode: "switch",
}) {}

/** Clicks a player's page at `at`. */
export class Click extends Command.Service<Click>()("browser-wall/Click", {
  args: { player: PlayerId, at: Pixel },
  group: ["player"],
  mode: "queue",
}) {}

/** Scrolls a player's page by `deltaY` pixels at `at`. */
export class Scroll extends Command.Service<Scroll>()("browser-wall/Scroll", {
  args: { player: PlayerId, at: Pixel, deltaY: Schema.Int },
  group: ["player"],
  mode: "queue",
}) {}

/** Opens `url` in a player's page, as typing it into the address bar does: the page before stays in its history. */
export class Navigate extends Command.Service<Navigate>()("browser-wall/Navigate", {
  args: { player: PlayerId, name: Schema.String, url: Schema.String },
  group: ["player"],
  mode: "queue",
}) {}

/** Goes back or forward in a player's page's history, or loads the page again. */
export class Go extends Command.Service<Go>()("browser-wall/Go", {
  args: { player: PlayerId, to: Schema.Literals(["back", "forward", "reload"]) },
  group: ["player"],
  mode: "queue",
}) {}

/** Asks a player for an address, their page's own to start with: what they enter comes back as `Browsed`. */
export class AskAddress extends Command.Service<AskAddress>()("browser-wall/AskAddress", {
  args: { player: PlayerId },
}) {}

/** Tells a player something in chat. */
export class Tell extends Command.Service<Tell>()("browser-wall/Tell", {
  args: { player: PlayerId, text: Schema.String },
}) {}

/** Shows a player's page by its viewer entry. */
const show = (player: typeof PlayerId.Type, viewer: typeof Viewer.Type) => ShowPage.make({ player, name: viewer.name, url: viewer.url });

export const BrowserWall = Component.define({
  name: "BrowserWall",
  model: Schema.Struct({
    /** Where the wall stands, once it does: what aiming at it is checked against. */
    wall: Schema.NullOr(Placement),
    viewers: Schema.Record(PlayerId, Viewer),
  }),
  message: WallMessage,
}).logic({
  init: ($) => $.set({ wall: null, viewers: {} }).run(BuildWall.make()),
  update: {
    BuiltWall: ($, { wall, online }) => {
      const joined = Array.map(online, ({ player, name }) => ({ player, viewer: { name, page: "showing" as const, url: home } }));
      const viewers = { ...$.model.viewers, ...Record.fromEntries(Array.map(joined, ({ player, viewer }) => [player, viewer] as const)) };
      return $.set({ wall, viewers }).run(...Array.map(joined, ({ player, viewer }) => show(player, viewer)));
    },
    Joined: ($, { player, name }) => {
      const viewer = { name, page: "showing" as const, url: home };
      return $.evolve({ viewers: (viewers) => ({ ...viewers, [player]: viewer }) })
        .run(show(player, viewer))
        .run(Tell.make({ player, text: help }));
    },
    Left: ($, { player }) => {
      if ($.model.viewers[player] === undefined) return $.model;
      const { [player]: _, ...viewers } = $.model.viewers;
      return $.evolve({ viewers }).run(Command.interrupt(ShowPage, { player }));
    },
    Pressed: ($, { player, at }) => {
      const viewer = $.model.viewers[player];
      if (viewer === undefined) return $.model;
      if (viewer.page === "lost") {
        const reopened = { ...viewer, page: "showing" as const };
        return $.evolve({ viewers: (viewers) => ({ ...viewers, [player]: reopened }) }).run(show(player, reopened));
      }
      const target = targetOf(at);
      switch (target._tag) {
        case "Page":
          return $.run(Click.make({ player, at: target.at }));
        case "Back":
          return $.run(Go.make({ player, to: "back" }));
        case "Forward":
          return $.run(Go.make({ player, to: "forward" }));
        case "Reload":
          return $.run(Go.make({ player, to: "reload" }));
        case "Address":
          return $.run(AskAddress.make({ player }));
        case "Nothing":
          return $.model;
      }
    },
    ChangedSlot: ($, { player, from, to, at }) => {
      const steps = scrollSteps(from, to);
      const target = targetOf(at);
      if ($.model.viewers[player]?.page !== "showing" || steps === 0 || target._tag !== "Page") return $.model;
      return $.run(Scroll.make({ player, at: target.at, deltaY: steps * scrollStep }));
    },
    Browsed: ($, { player, url }) => {
      const viewer = $.model.viewers[player];
      if (viewer === undefined) return $.model;
      if (!isPageUrl(url)) return $.run(Tell.make({ player, text: notAPage(url) }));
      const browsing = { ...viewer, page: "showing" as const, url };
      const updated = $.evolve({ viewers: (viewers) => ({ ...viewers, [player]: browsing }) });
      // A page that shows goes there, keeping its history; a lost one opens anew.
      return viewer.page === "showing" ? updated.run(Navigate.make({ player, name: viewer.name, url })) : updated.run(show(player, browsing));
    },
    LostPage: ($, { player, reason }) => {
      const viewer = $.model.viewers[player];
      if (viewer === undefined) return $.model;
      return $.evolve({ viewers: (viewers) => ({ ...viewers, [player]: { ...viewer, page: "lost" as const } }) })
        .run(Tell.make({ player, text: lostText(reason) }));
    },
  },
});
