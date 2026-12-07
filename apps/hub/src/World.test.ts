import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import { chunks, column, gate, ground, reach, spawn } from "./World.ts";

/** The block at `x`, `y`, `z`, air where no run is. */
const blockAt = (x: number, y: number, z: number) =>
  Array.findFirst(column(x, z), (run) => run.from <= y && y < run.to).pipe((found) => (found._tag === "Some" ? found.value.block : "minecraft:air"));

const everyColumn = Array.flatMap(Array.range(-reach - 4, reach + 4), (x) => Array.map(Array.range(-reach - 4, reach + 4), (z) => [x, z] as const));

describe("Hub world", () => {
  test("players arrive on the plane, with room to stand and nothing between them and the middle of the gate", () => {
    expect(blockAt(Math.floor(spawn.x), spawn.y - 1, Math.floor(spawn.z))).toBe("minecraft:white_concrete");
    expect(blockAt(Math.floor(spawn.x), spawn.y, Math.floor(spawn.z))).toBe("minecraft:air");
    expect(blockAt(Math.floor(spawn.x), spawn.y + 1, Math.floor(spawn.z))).toBe("minecraft:air");
    const eyes = { x: spawn.x, y: spawn.y + 1.62, z: spawn.z };
    for (const step of Array.range(1, 40)) {
      const t = step / 40;
      const point = { x: eyes.x + (gate.x - eyes.x) * t, y: eyes.y + (gate.y - eyes.y) * t, z: eyes.z + (gate.z - eyes.z) * t };
      expect(blockAt(Math.floor(point.x), Math.floor(point.y), Math.floor(point.z))).toBe("minecraft:air");
    }
  });

  test("the door is a frame standing in the channel, open from the water to its lintel", () => {
    const z = Math.floor(gate.z);
    expect(blockAt(-7, ground, z)).toBe("minecraft:black_concrete");
    expect(blockAt(7, ground + 10, z)).toBe("minecraft:black_concrete");
    expect(blockAt(0, ground + 21, z)).toBe("minecraft:black_concrete");
    expect(blockAt(0, ground + 20, z)).toBe("minecraft:air");
    expect(blockAt(0, ground, z)).toBe("minecraft:water");
    expect(blockAt(0, Math.floor(gate.y), z)).toBe("minecraft:air");
    expect(blockAt(0, ground, z + 2)).toBe("minecraft:water");
    expect(blockAt(0, ground - 1, z + 2)).toBe("minecraft:black_concrete");
  });

  test("stays within the chunks the game loads, and nothing lies beyond the plane", () => {
    const loaded = new Set(Array.map(chunks, ([x, z]) => `${x},${z}`));
    for (const [x, z] of everyColumn) {
      if (column(x, z).length > 0) expect(loaded.has(`${Math.floor(x / 16)},${Math.floor(z / 16)}`)).toBe(true);
    }
    expect(column(reach + 1, 0)).toEqual([]);
    expect(column(0, -reach - 1)).toEqual([]);
  });

  test("every column is grounded: its runs go bottom up without overlap, with the plane at ground", () => {
    for (const [x, z] of everyColumn) {
      const runs = column(x, z);
      if (runs.length === 0) continue;
      expect(Array.some(runs, (run) => run.from <= ground && ground < run.to && run.block !== "minecraft:air")).toBe(true);
      for (const [below, above] of Array.zip(runs, Array.drop(runs, 1))) expect(below.to).toBeLessThanOrEqual(above.from);
    }
  });
});
