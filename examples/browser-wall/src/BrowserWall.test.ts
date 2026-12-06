import { decodeRecording } from "@minekube/games/testing";
import { Schemas } from "@minekube/paper/schemas";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, Record } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import {
  browsed,
  browseSuggestions,
  BrowserWall,
  BuildWall,
  Click,
  cornerOf,
  grid,
  height,
  help,
  home,
  isPageUrl,
  lostText,
  notAPage,
  pixelOnWall,
  type Placement,
  pointOnWall,
  Scroll,
  scrollSteps,
  ShowPage,
  Tell,
  tileBlock,
  WallMessage,
  width,
} from "./BrowserWall.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = { player: PlayerId.make("b2fd8387-c4d5-3f70-bdad-86ce5faea46a"), name: "Alex" };
const sam = { player: PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af"), name: "Sam" };
const wall: Placement = { facing: "SOUTH", topLeft: { x: -1, y: -58, z: -4 } };
const button = { x: 128, y: 74 };

/** A Story past `init` with the wall built and nobody online. */
const built = () =>
  Story.start(BrowserWall, {})
    .expectExact(BuildWall.make())
    .resolve(BuildWall, WallMessage.BuiltWall({ wall, online: [] }));

/** `built` with `player` joined: their page shows, and they were told how to use the wall. */
const joined = (player: typeof alex) =>
  built()
    .send(WallMessage.Joined(player))
    .expectExact(ShowPage.make({ ...player, url: home }), Tell.make({ player: player.player, text: help }))
    .resolve(Tell, Component.noop);

describe("the wall's geometry", () => {
  test("a hit on the wall is the page pixel under it, for every facing", () => {
    for (const facing of ["NORTH", "EAST", "SOUTH", "WEST"] as const) {
      const corner = cornerOf(facing, wall.topLeft);
      for (const pixel of [{ x: 0, y: 0 }, button, { x: width - 1, y: height - 1 }, { x: 200, y: 31 }]) {
        expect(pixelOnWall(facing, corner, pointOnWall(facing, corner, pixel, -0.43))).toEqual(pixel);
      }
      expect(pixelOnWall(facing, corner, pointOnWall(facing, corner, { x: width, y: 10 }, 0))).toBeUndefined();
      expect(pixelOnWall(facing, corner, pointOnWall(facing, corner, { x: 10, y: -1 }, 0))).toBeUndefined();
    }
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
    const story = Story.start(BrowserWall, {})
      .expectExact(BuildWall.make())
      .resolve(BuildWall, WallMessage.BuiltWall({ wall, online: [alex, sam] }))
      .expectExact(ShowPage.make({ ...alex, url: home }), ShowPage.make({ ...sam, url: home }));
    expect(story.model.wall).toEqual(wall);
    expect(Record.keys(story.model.viewers)).toEqual([alex.player, sam.player]);
  });

  test("a click on the wall clicks the clicking player's page there", () => {
    joined(alex)
      .send(WallMessage.Pressed({ player: alex.player, at: button }))
      .expectExact(ShowPage.make({ ...alex, url: home }), Click.make({ player: alex.player, at: button }));
  });

  test("a hotbar step scrolls the player's page by one step a slot", () => {
    joined(alex)
      .send(WallMessage.ChangedSlot({ player: alex.player, from: 8, to: 0, at: button }))
      .expectExact(ShowPage.make({ ...alex, url: home }), Scroll.make({ player: alex.player, at: button, deltaY: 64 }))
      .resolve(Scroll, Component.noop)
      .send(WallMessage.ChangedSlot({ player: alex.player, from: 0, to: 7, at: button }))
      .expectExact(ShowPage.make({ ...alex, url: home }), Scroll.make({ player: alex.player, at: button, deltaY: -128 }));
  });

  test("a player who leaves closes their page only", () => {
    const story = built()
      .send(WallMessage.Joined(alex))
      .resolve(Tell, Component.noop)
      .send(WallMessage.Joined(sam))
      .resolve(Tell, Component.noop)
      .send(WallMessage.Left({ player: alex.player }))
      // Alex's page is interrupted: only Sam's is still showing.
      .expectExact(ShowPage.make({ ...sam, url: home }));
    expect(Record.keys(story.model.viewers)).toEqual([sam.player]);
  });

  test("a lost page says so, and a click opens it again", () => {
    const story = joined(alex)
      .resolve(ShowPage, WallMessage.LostPage({ player: alex.player, reason: "connect: refused" }))
      .expectExact(Tell.make({ player: alex.player, text: lostText("connect: refused") }))
      .resolve(Tell, Component.noop)
      .send(WallMessage.ChangedSlot({ player: alex.player, from: 0, to: 1, at: button }))
      .expectNone()
      .send(WallMessage.Pressed({ player: alex.player, at: button }))
      .expectExact(ShowPage.make({ ...alex, url: home }));
    expect(story.model.viewers[alex.player]?.page).toBe("showing");
  });

  test("/browse opens a web page for that player, and refuses what is none", () => {
    joined(alex)
      .send(WallMessage.Browsed({ player: alex.player, url: "https://example.com" }))
      .expectExact(ShowPage.make({ ...alex, url: "https://example.com" }))
      .send(WallMessage.Browsed({ player: alex.player, url: "file:///etc/passwd" }))
      .expectHas(Tell.make({ player: alex.player, text: notAPage("file:///etc/passwd") }));
  });

  test("players who are not watching are ignored", () => {
    built()
      .send(WallMessage.Pressed({ player: alex.player, at: button }))
      .send(WallMessage.ChangedSlot({ player: alex.player, from: 0, to: 1, at: button }))
      .send(WallMessage.Left({ player: alex.player }))
      .expectNone();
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
