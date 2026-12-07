import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import { chunks, column, ground, reach, spawn, trees, welcome } from "./World.ts";

/** The block at `x`, `y`, `z`, air where no run is. */
const blockAt = (x: number, y: number, z: number) =>
  Array.findFirst(column(x, z), (run) => run.from <= y && y < run.to).pipe((found) => (found._tag === "Some" ? found.value.block : "minecraft:air"));

const everyColumn = Array.flatMap(Array.range(-reach - 4, reach + 4), (x) => Array.map(Array.range(-reach - 4, reach + 4), (z) => [x, z] as const));

describe("Hub world", () => {
  test("players arrive on the plaza's sea lantern, with room to stand and nothing between them and the welcome", () => {
    expect(blockAt(Math.floor(spawn.x), spawn.y - 1, Math.floor(spawn.z))).toBe("minecraft:sea_lantern");
    expect(blockAt(Math.floor(spawn.x), spawn.y, Math.floor(spawn.z))).toBe("minecraft:air");
    expect(blockAt(Math.floor(spawn.x), spawn.y + 1, Math.floor(spawn.z))).toBe("minecraft:air");
    // The line of sight from the eyes to the welcome, block by block.
    const eyes = { x: spawn.x, y: spawn.y + 1.62, z: spawn.z };
    for (const step of Array.range(1, 40)) {
      const t = step / 40;
      const point = { x: eyes.x + (welcome.x - eyes.x) * t, y: eyes.y + (welcome.y - eyes.y) * t, z: eyes.z + (welcome.z - eyes.z) * t };
      expect(blockAt(Math.floor(point.x), Math.floor(point.y), Math.floor(point.z))).toBe("minecraft:air");
    }
  });

  test("the welcome floats above the island, over the north path", () => {
    expect(blockAt(Math.floor(welcome.x), ground, Math.floor(welcome.z))).toBe("minecraft:dirt_path");
    expect(welcome.z).toBeLessThan(spawn.z);
  });

  test("stays within the chunks the game loads, and is an island: nothing at its rim", () => {
    const loaded = new Set(Array.map(chunks, ([x, z]) => `${x},${z}`));
    for (const [x, z] of everyColumn) {
      if (column(x, z).length > 0) expect(loaded.has(`${Math.floor(x / 16)},${Math.floor(z / 16)}`)).toBe(true);
    }
    expect(column(reach, 0)).toEqual([]);
    expect(column(0, -reach)).toEqual([]);
  });

  test("every column is grounded: its runs go bottom up without overlap, with the surface at ground", () => {
    for (const [x, z] of everyColumn) {
      const runs = column(x, z);
      if (runs.length === 0) continue;
      expect(Array.some(runs, (run) => run.from <= ground && ground < run.to && run.block !== "minecraft:air")).toBe(true);
      for (const [below, above] of Array.zip(runs, Array.drop(runs, 1))) expect(below.to).toBeLessThanOrEqual(above.from);
    }
  });

  test("trees stand on grass, on the island", () => {
    for (const tree of trees) {
      expect(blockAt(tree.x, ground, tree.z)).toBe("minecraft:grass_block");
      expect(blockAt(tree.x, ground + 1, tree.z)).toMatch(/_log$/);
    }
  });
});
