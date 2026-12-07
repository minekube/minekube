import { decodeRecording, story } from "@minekube/paper/testing";
import { Schemas } from "@minekube/paper-types/schemas";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, Record } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import {
  addressed,
  AskAddress,
  browsed,
  browseSuggestions,
  BrowserWall,
  BuildWall,
  Click,
  cornerOf,
  Go,
  grid,
  height,
  help,
  home,
  isPageUrl,
  lostText,
  Navigate,
  notAPage,
  onWall,
  pixelOnWall,
  type Placement,
  pointOnWall,
  Scroll,
  scrollSteps,
  ShowPage,
  shownAddress,
  targetOf,
  Tell,
  tileBlock,
  toolbar,
  wall as wallSize,
  WallMessage,
  width,
} from "./BrowserWall.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = { player: PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a"), name: "Alex" };
const sam = { player: PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af"), name: "Sam" };
const wall: Placement = { facing: "SOUTH", topLeft: { x: -1, y: -58, z: -4 } };
/** A pixel of the page, and where it is on the wall: below the toolbar. */
const button = { x: 128, y: 74 };
const buttonOnWall = onWall(button);

type Steps = Story.Steps<typeof BrowserWall>;

/** Past `init`, with the wall built and nobody online. */
const built = (s: Steps) =>
  s.expectExact(BuildWall.make())
    .resolve(BuildWall, WallMessage.BuiltWall({ wall, online: [] }));

/** `built` with `player` joined: their page shows, and they were told how to use the wall. */
const joined = (player: typeof alex) => (s: Steps) =>
  built(s)
    .send(WallMessage.Joined(player))
    .expectExact(ShowPage.make({ ...player, url: home }), Tell.make({ player: player.player, text: help }))
    .resolve(Tell, Component.noop);

/** The end of a story: `player`'s page, which shows for as long as they watch, breaks off, and they are told. */
const closed = (player: typeof alex) => (s: Steps) =>
  s.resolve(ShowPage.make({ ...player, url: home }), WallMessage.LostPage({ player: player.player, reason: "the test ends" }))
    .expectHas(Tell.make({ player: player.player, text: lostText("the test ends") }))
    .resolve(Tell, Component.noop);

describe("the wall's geometry", () => {
  test("a hit on the wall is the wall pixel under it, for every facing", () => {
    for (const facing of ["NORTH", "EAST", "SOUTH", "WEST"] as const) {
      const corner = cornerOf(facing, wall.topLeft);
      for (const pixel of [{ x: 0, y: 0 }, buttonOnWall, { x: wallSize.width - 1, y: wallSize.height - 1 }, { x: 200, y: 31 }]) {
        expect(pixelOnWall(facing, corner, pointOnWall(facing, corner, pixel, -0.43))).toEqual(pixel);
      }
      expect(pixelOnWall(facing, corner, pointOnWall(facing, corner, { x: wallSize.width, y: 10 }, 0))).toBeUndefined();
      expect(pixelOnWall(facing, corner, pointOnWall(facing, corner, { x: 10, y: -1 }, 0))).toBeUndefined();
    }
  });

  test("the top row of maps is the toolbar, the rest the page", () => {
    const bar = toolbar.tabs + 10;
    expect(targetOf({ x: toolbar.back.x + 1, y: bar })).toEqual({ _tag: "Back" });
    expect(targetOf({ x: toolbar.forward.x + 1, y: bar })).toEqual({ _tag: "Forward" });
    expect(targetOf({ x: toolbar.reload.x + 1, y: bar })).toEqual({ _tag: "Reload" });
    expect(targetOf({ x: 600, y: bar })).toEqual({ _tag: "Address" });
    // The tab strip and the gaps between the controls do nothing.
    expect(targetOf({ x: 600, y: 5 })).toEqual({ _tag: "Nothing" });
    expect(targetOf({ x: toolbar.address.x - 2, y: bar })).toEqual({ _tag: "Nothing" });
    expect(targetOf(buttonOnWall)).toEqual({ _tag: "Page", at: button });
    expect(targetOf({ x: 0, y: toolbar.height })).toEqual({ _tag: "Page", at: { x: 0, y: 0 } });
    expect(wallSize.height - toolbar.height).toBe(height);
    expect(wallSize.width).toBe(width);
  });

  test("maps run row by row from the top left, as a viewer facing the wall sees them", () => {
    expect(Array.map([0, 1, grid.columns, grid.columns + 1], (index) => tileBlock("SOUTH", wall.topLeft, index))).toEqual([
      { x: -1, y: -58, z: -4 },
      { x: 0, y: -58, z: -4 },
      { x: -1, y: -59, z: -4 },
      { x: 0, y: -59, z: -4 },
    ]);
    // Facing north, the viewer's right is west.
    expect(tileBlock("NORTH", wall.topLeft, 1)).toEqual({ x: -2, y: -58, z: -4 });
  });

  test("hotbar slots scroll the short way round, 8 to 0 down and 0 to 8 up", () => {
    expect(scrollSteps(3, 4)).toBe(1);
    expect(scrollSteps(4, 3)).toBe(-1);
    expect(scrollSteps(8, 0)).toBe(1);
    expect(scrollSteps(0, 8)).toBe(-1);
    expect(scrollSteps(0, 4)).toBe(4);
    expect(scrollSteps(0, 5)).toBe(-4);
    expect(scrollSteps(2, 2)).toBe(0);
  });

  test("players open the wall's page or web pages", () => {
    expect(isPageUrl(home)).toBe(true);
    expect(isPageUrl("https://example.com/a?b=c")).toBe(true);
    expect(isPageUrl("file:///etc/passwd")).toBe(false);
    expect(isPageUrl("javascript:alert(1)")).toBe(false);
  });

  test("the address bar reads what was typed as a browser does, and shows the wall's page as home", () => {
    expect(addressed("")).toBe(home);
    expect(addressed(" home ")).toBe(home);
    expect(addressed("example.com")).toBe("https://example.com");
    expect(addressed("example.com/a?b=c")).toBe("https://example.com/a?b=c");
    expect(addressed("http://example.com")).toBe("http://example.com");
    expect(addressed("not a page")).toBe("not a page");
    expect(shownAddress("data:text/html;charset=utf-8,%3C!doctype")).toBe(home);
    expect(shownAddress("https://example.com/")).toBe("https://example.com/");
  });

  test("/browse opens what was typed, the wall's page without it, and suggests how a page starts", () => {
    expect(browsed([])).toBe(home);
    expect(browsed(["https://example.com"])).toBe("https://example.com");
    // Two words are no page: the player is told so.
    expect(isPageUrl(browsed(["https://example.com", "x"]))).toBe(false);
    expect(browseSuggestions([""])).toEqual([home, "https://"]);
    expect(browseSuggestions(["ht"])).toEqual(["https://"]);
    expect(browseSuggestions(["https://example.com"])).toEqual([]);
    expect(browseSuggestions(["https://example.com", ""])).toEqual([]);
  });
});

describe("the wall's rules", () => {
  test("shows every player online when the wall goes up a page of their own", () => {
    const end = story(BrowserWall, (s) =>
      s.expectExact(BuildWall.make())
        .resolve(BuildWall, WallMessage.BuiltWall({ wall, online: [alex, sam] }))
        .expectExact(ShowPage.make({ ...alex, url: home }), ShowPage.make({ ...sam, url: home }))
        .check(({ model }) => {
          expect(model.wall).toEqual(wall);
          expect(Record.keys(model.viewers)).toEqual([alex.player, sam.player]);
        })
        .pipe(closed(alex), closed(sam)));
    expect(end.model.wall).toEqual(wall);
  });

  test("a click on the page clicks the clicking player's page there", () => {
    story(BrowserWall, (s) =>
      s.pipe(joined(alex))
        .send(WallMessage.Pressed({ player: alex.player, at: buttonOnWall }))
        .expectExact(ShowPage.make({ ...alex, url: home }), Click.make({ player: alex.player, at: button }))
        .resolve(Click, Component.noop)
        .pipe(closed(alex)));
  });

  test("a click on the toolbar goes back, forward, reloads, or asks for an address", () => {
    const bar = toolbar.tabs + 10;
    story(BrowserWall, (s) =>
      s.pipe(joined(alex))
        .send(WallMessage.Pressed({ player: alex.player, at: { x: toolbar.back.x + 1, y: bar } }))
        .expectHas(Go.make({ player: alex.player, to: "back" }))
        .resolve(Go, Component.noop)
        .send(WallMessage.Pressed({ player: alex.player, at: { x: toolbar.forward.x + 1, y: bar } }))
        .expectHas(Go.make({ player: alex.player, to: "forward" }))
        .resolve(Go, Component.noop)
        .send(WallMessage.Pressed({ player: alex.player, at: { x: toolbar.reload.x + 1, y: bar } }))
        .expectHas(Go.make({ player: alex.player, to: "reload" }))
        .resolve(Go, Component.noop)
        .send(WallMessage.Pressed({ player: alex.player, at: { x: 600, y: bar } }))
        .expectHas(AskAddress.make({ player: alex.player }))
        .resolve(AskAddress, Component.noop)
        // The tab strip does nothing; nor does the hotbar while aiming at the toolbar.
        .send(WallMessage.Pressed({ player: alex.player, at: { x: 600, y: 5 } }))
        .send(WallMessage.ChangedSlot({ player: alex.player, from: 0, to: 1, at: { x: 600, y: bar } }))
        .expectExact(ShowPage.make({ ...alex, url: home }))
        .pipe(closed(alex)));
  });

  test("a hotbar step scrolls the player's page by one step a slot", () => {
    story(BrowserWall, (s) =>
      s.pipe(joined(alex))
        .send(WallMessage.ChangedSlot({ player: alex.player, from: 8, to: 0, at: buttonOnWall }))
        .expectExact(ShowPage.make({ ...alex, url: home }), Scroll.make({ player: alex.player, at: button, deltaY: 64 }))
        .resolve(Scroll, Component.noop)
        .send(WallMessage.ChangedSlot({ player: alex.player, from: 0, to: 7, at: buttonOnWall }))
        .expectExact(ShowPage.make({ ...alex, url: home }), Scroll.make({ player: alex.player, at: button, deltaY: -128 }))
        .resolve(Scroll, Component.noop)
        .pipe(closed(alex)));
  });

  test("a player who leaves closes their page only", () => {
    const end = story(BrowserWall, (s) =>
      s.pipe(built)
        .send(WallMessage.Joined(alex))
        .resolve(Tell, Component.noop)
        .send(WallMessage.Joined(sam))
        .resolve(Tell, Component.noop)
        .send(WallMessage.Left({ player: alex.player }))
        // Alex's page is interrupted: only Sam's is still showing.
        .expectExact(ShowPage.make({ ...sam, url: home }))
        .check(({ model }) => expect(Record.keys(model.viewers)).toEqual([sam.player]))
        .pipe(closed(sam)));
    expect(Record.keys(end.model.viewers)).toEqual([sam.player]);
  });

  test("a lost page says so, and a click opens it again", () => {
    story(BrowserWall, (s) =>
      s.pipe(joined(alex))
        .resolve(ShowPage, WallMessage.LostPage({ player: alex.player, reason: "connect: refused" }))
        .expectExact(Tell.make({ player: alex.player, text: lostText("connect: refused") }))
        .resolve(Tell, Component.noop)
        .send(WallMessage.ChangedSlot({ player: alex.player, from: 0, to: 1, at: buttonOnWall }))
        .expectNone()
        .send(WallMessage.Pressed({ player: alex.player, at: buttonOnWall }))
        .expectExact(ShowPage.make({ ...alex, url: home }))
        .check(({ model }) => expect(model.viewers[alex.player]?.page).toBe("showing"))
        .pipe(closed(alex)));
  });

  test("/browse takes the player's page to a web page, and refuses what is none", () => {
    story(BrowserWall, (s) =>
      s.pipe(joined(alex))
        .send(WallMessage.Browsed({ player: alex.player, url: "https://example.com" }))
        .expectExact(ShowPage.make({ ...alex, url: home }), Navigate.make({ ...alex, url: "https://example.com" }))
        .resolve(Navigate, Component.noop)
        .send(WallMessage.Browsed({ player: alex.player, url: "file:///etc/passwd" }))
        .expectHas(Tell.make({ player: alex.player, text: notAPage("file:///etc/passwd") }))
        .resolve(Tell, Component.noop)
        .pipe(closed(alex)));
  });

  test("/browse opens a lost page anew, at the page asked for", () => {
    story(BrowserWall, (s) =>
      s.pipe(joined(alex))
        .resolve(ShowPage, WallMessage.LostPage({ player: alex.player, reason: "connect: refused" }))
        .resolve(Tell, Component.noop)
        .send(WallMessage.Browsed({ player: alex.player, url: "https://example.com" }))
        .expectExact(ShowPage.make({ ...alex, url: "https://example.com" }))
        .resolve(ShowPage, WallMessage.LostPage({ player: alex.player, reason: "the test ends" }))
        .resolve(Tell, Component.noop));
  });

  test("players who are not watching are ignored", () => {
    story(BrowserWall, (s) =>
      s.pipe(built)
        .send(WallMessage.Pressed({ player: alex.player, at: buttonOnWall }))
        .send(WallMessage.ChangedSlot({ player: alex.player, from: 0, to: 1, at: buttonOnWall }))
        .send(WallMessage.Left({ player: alex.player }))
        .expectNone());
  });
});

const root = `${import.meta.dir}/..`;
const recordings = [...new Glob("recordings/*.ndjson").scanSync(root)];
const frames = (recording: string) =>
  Effect.promise(() => Bun.file(`${root}/${recording}`).text()).pipe(Effect.flatMap((text) => decodeRecording(text)));

describe("recorded sessions replay through today's rules", () => {
  test("there is at least one recording", () => expect(recordings.length).toBeGreaterThan(0));

  for (const recording of recordings) {
    test(recording, () =>
      Effect.runPromise(Effect.gen(function* () {
        const log = yield* frames(recording);
        const replay = Story.fromLog(BrowserWall, log);
        expect(replay.divergence).toBeUndefined();
        expect(replay.replayed).toBeGreaterThan(0);
      })));
  }
});
