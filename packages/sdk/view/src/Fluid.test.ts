import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import * as Environment from "./Environment.ts";
import * as Fluid from "./Fluid.ts";
import type * as World from "./World.ts";

const water: World.FluidFacts = { layer: "TRANSLUCENT", still: "block/water_still", flowing: "block/water_flow", overlay: "block/water_overlay" };

/** One fluid block's 40 bytes. */
const record = (fields: { faces: number; flags?: number; heights?: readonly [number, number, number, number]; s?: number; c?: number }) => {
  const bytes = new DataView(new ArrayBuffer(Fluid.size));
  bytes.setUint16(0, 5, true);
  bytes.setUint8(2, fields.faces);
  bytes.setUint8(3, fields.flags ?? 0);
  Array.forEach(fields.heights ?? [0.8888889, 0.8888889, 0.8888889, 0.8888889], (height, at) => bytes.setFloat32(4 + at * 4, height, true));
  bytes.setFloat32(20, fields.s ?? 0, true);
  bytes.setFloat32(24, fields.c ?? 0, true);
  bytes.setUint32(28, 0xff3f76e4, true);
  bytes.setUint32(32, 0xf000f0, true);
  bytes.setUint32(36, 0xf000f0, true);
  return new Uint8Array(bytes.buffer);
};

describe("Fluid", () => {
  test("reads the fluid blocks of a section", () => {
    const blocks = Fluid.blocks(new Uint8Array([...record({ faces: 2 }), ...record({ faces: 1 })]));
    expect(Array.map(blocks, (block) => [block.index, block.bytes.getUint8(2)])).toEqual([[5, 2], [5, 1]]);
  });

  test("draws a still top from both sides, lowered a little, shaded as up", () => {
    const [front, back, ...rest] = Fluid.quads(Fluid.blocks(record({ faces: 2, flags: 2 }))[0], water, Environment.noon.shades, 3, 4, 5);
    expect(rest).toEqual([]);
    expect(front.sprite).toBe("block/water_still");
    expect(Array.filter(front.positions, (_, at) => at % 3 === 1)).toEqual(Array.replicate(4)(Math.fround(4 + Math.fround(Math.fround(0.8888889) - Math.fround(0.001)))));
    expect(front.uvs).toEqual([0, 0, 0, 1, 1, 1, 1, 0]);
    expect(back.positions).toEqual(Array.flatMap([0, 3, 2, 1], (corner) => front.positions.slice(corner * 3, corner * 3 + 3)));
    expect(front.color).toBe(0xff3f76e4);
  });

  test("draws a side next to glass with the overlay and without a back face", () => {
    const quads = Fluid.quads(Fluid.blocks(record({ faces: 4, flags: 4 }))[0], water, Environment.noon.shades, 0, 0, 0);
    expect(Array.map(quads, (quad) => quad.sprite)).toEqual(["block/water_overlay"]);
    // North: shaded as up times north, 0.8 of the tint's color channels.
    expect(quads[0].color).toBe(0xff325eb6);
  });
});
