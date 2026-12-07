import { describe, expect, test } from "bun:test";
import { Array, Effect, Schema } from "effect";
import { Component, Renderer, UiSchema } from "effect/ui";
import * as Departures from "./departures.ts";
import { Hall } from "./Hall.ts";
import * as Board from "./kit/Board.ts";
import * as Reveal from "./kit/Reveal.ts";
import * as SceneHost from "./scene/Host.ts";
import * as Block from "./world/Block.ts";
import * as Host from "./world/Host.ts";
import * as Place from "./world/Place.ts";
import * as Raster from "./world/Raster.ts";
import { chunks, fallen, ground, site, spawn } from "./World.ts";

// The hub's world as game.ts draws it, without a server: the site cleared, the hall on it; players arrive on its floor
// and see down the nave to the board, and every block lies in the chunks the game loads.

const time = "12:00 UTC";
const rows = Departures.rows({ time, arrived: undefined });

const World = Component.withElements(Place.vocabulary<{ readonly World: string }>())({ name: "HubWorld", model: Schema.Struct({}), message: UiSchema.TaggedEnum({ Drawn: {} }) }).make({
  init: () => ({}),
  update: { Drawn: ($) => $ },
  view: (h) =>
    h.region(
      h.box.from(site.from.x, site.from.y, site.from.z).to(site.to.x, site.to.y, site.to.z).block("minecraft:air"),
      Hall(h, { props: { board: { from: rows, to: rows, step: Board.duration(rows, rows) }, time } }),
    ),
});

/** Runs `check` on the world drawn on a world host, with a scene host for the displays. */
const run = (check: (world: Host.WorldHost) => void) => {
  let changes = 0;
  const world = Host.make(() => void changes++);
  const scene = SceneHost.make(() => void changes++);
  const place = Place.host({ renderer: world.host, container: world.container }, { renderer: scene.host, container: scene.container }, "hub");
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* Renderer.mount(World, {}, place.container);
    yield* Reveal.shown(() => changes);
    check(world);
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point: the world, mounted on its own host.
  }).pipe(Effect.provide(Renderer.layer(place.host)))));
};

const at = (world: Host.WorldHost, x: number, y: number, z: number) => Block.stateOf(world.blockAt(x, y, z)).id;

describe("Hub world", () => {
  test("players arrive on the hall's floor, with room to stand and a clear view down the nave to the board", () =>
    run((world) => {
      const [x, z] = [Math.floor(spawn.x), Math.floor(spawn.z)];
      expect(at(world, x, ground, z)).not.toBe("minecraft:air");
      expect(at(world, x, spawn.y, z)).toBe("minecraft:air");
      expect(at(world, x, spawn.y + 1, z)).toBe("minecraft:air");
      expect(spawn.y).toBeGreaterThan(fallen);
      const eyes = { x: spawn.x, y: spawn.y + 1.62, z: spawn.z };
      const board = { x: 0.5, y: ground + 12.5, z: -93 };
      for (const step of Array.range(1, 99)) {
        const t = step / 100;
        const point = { x: eyes.x + (board.x - eyes.x) * t, y: eyes.y + (board.y - eyes.y) * t, z: eyes.z + (board.z - eyes.z) * t };
        expect(at(world, Math.floor(point.x), Math.floor(point.y), Math.floor(point.z))).toBe("minecraft:air");
      }
    }));

  test("the site clears what the plane before it left: its surface, the channel and the gate", () =>
    run((world) => {
      // Off the hall's floor, the plane's surface; inside the nave, the gate's lintel and a post.
      expect(at(world, 40, ground, 40)).toBe("minecraft:air");
      expect(at(world, -44, ground, -44)).toBe("minecraft:air");
      expect(at(world, 0, ground + 21, -22)).toBe("minecraft:air");
      expect(at(world, 7, ground + 10, -22)).toBe("minecraft:air");
    }));

  test("every block lies in the chunks the game loads, with a ring of them around the hall", () =>
    run((world) => {
      const loaded = new Set(Array.map(chunks, ([x, z]) => `${x},${z}`));
      for (const key of world.sections()) {
        const [sx, , sz] = Raster.sectionOf(key);
        expect(loaded.has(`${sx},${sz}`)).toBe(true);
      }
      // The chunks the hall's floor is in have their eight neighbors loaded.
      const hall = Array.filter(chunks, ([x, z]) => at(world, x * 16 + 3, ground, z * 16 + 3) !== "minecraft:air");
      expect(hall.length).toBeGreaterThan(0);
      for (const [x, z] of hall) for (const [dx, dz] of [[-1, -1], [1, 1], [-1, 1], [1, -1]] as const) expect(loaded.has(`${x + dx},${z + dz}`)).toBe(true);
    }));
});
