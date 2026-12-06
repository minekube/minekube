import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import * as Clouds from "./Clouds.ts";
import * as World from "./World.ts";

/** An 8 by 8 texture with one cloud cell at 1, 1. */
const image = { width: 8, height: 8, pixels: Uint32Array.from({ length: 64 }, (_, at) => (at === 9 ? 0xffffffff : 0)) };

describe("Clouds", () => {
  test("lists a cell's faces as the client does: outer faces toward the camera, inside faces next to it", () => {
    const cells = Clouds.cells(image);
    expect(cells[9]).toBe(16 | 8 | 4 | 2 | 1);
    // The cell two east of the camera's, seen from below: the bottom, and the west side facing the camera.
    const far = Clouds.faces(cells, 8, 8, "below", -1, 1, true, 2);
    expect(Array.map(far, ({ x, z, direction, flags }) => [x, z, direction, flags])).toEqual([[2, 0, 0, 0], [2, 0, 4, 0]]);
    // The camera's own cell: also every face from inside.
    const own = Clouds.faces(cells, 8, 8, "inside", 1, 1, true, 2);
    expect(Array.map(own, ({ direction, flags }) => [direction, flags])).toEqual([[1, 0], [0, 0], ...Array.map([0, 1, 2, 3, 4, 5], (direction) => [direction, 16])]);
    // Fast clouds: one flat face, shaded as a top.
    expect(Clouds.faces(cells, 8, 8, "below", 1, 1, false, 2)).toEqual([{ x: 0, z: 0, direction: 0, flags: 32 }]);
  });

  test("drift with the game time, a whole tick on while the game is frozen", () => {
    const running = { _tag: "Tick", gameTime: 100, dayTime: 100, time: 1000, rate: 0.02 } as const;
    expect(World.gameTicks(running, 1025)).toBe(100.5);
    expect(World.gameTicks({ ...running, rate: 0 }, 5000)).toBe(101);
    const clouds = { color: 0xccffffff, height: 192.33, status: "FANCY", range: 2 };
    const at = (ticks: number) => Clouds.place(clouds, [0, 100, 0], ticks, 256, 256);
    expect(at(0).relative).toBe("below");
    // 0.03 blocks a tick: a cell of 12 blocks in 400 ticks.
    expect(at(400).cellX - at(0).cellX).toBe(1);
  });
});
