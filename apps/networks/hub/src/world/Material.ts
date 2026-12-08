import { Array, Predicate, Schema } from "effect";
import * as Block from "./Block.ts";

// What a shape is made of: one block, or a palette that picks a block per position, the way builders texture a
// surface. A mix weighs blocks against each other (stone bricks with some cracked and some mossy), in patches of a
// given size; a gradient changes the block along an axis of the shape (darker at the base, weathered toward the top),
// its edges dithered. Every choice is a function of the position and a seed, never of time or order, so the same tree
// renders the same world every time and a re-render that changed nothing changes no block.

/** A block, or a palette of blocks by position. */
export type Material = Block.Block | Palette;

/** Blocks in proportion to their weights, chosen per position by noise in patches of `grain` blocks. */
export interface Mix {
  readonly _tag: "Mix";
  readonly entries: ReadonlyArray<{ readonly material: Material; readonly weight: number }>;
  /** The size of the patches: 1 picks each block on its own, 3 in clumps about three blocks across. */
  readonly grain: number;
  readonly seed: number;
}

/** Materials along `axis` of the shape, each from its stop (0 at the shape's low end, 1 at its high end) on. */
export interface Gradient {
  readonly _tag: "Gradient";
  readonly axis: "x" | "y" | "z";
  readonly stops: ReadonlyArray<{ readonly at: number; readonly material: Material }>;
  /** How far, as a share of the shape, the boundary between two stops wanders: 0 is a straight line. */
  readonly dither: number;
  readonly seed: number;
}

export type Palette = Mix | Gradient;

/** What a `Material` is as data, any string for a key: what the shapes' props hold. */
export type MaterialData =
  | Block.BlockData
  | { readonly _tag: "Mix"; readonly entries: ReadonlyArray<{ readonly material: MaterialData; readonly weight: number }>; readonly grain: number; readonly seed: number }
  | {
    readonly _tag: "Gradient";
    readonly axis: "x" | "y" | "z";
    readonly stops: ReadonlyArray<{ readonly at: number; readonly material: MaterialData }>;
    readonly dither: number;
    readonly seed: number;
  };

const Axis = Schema.Literals(["x", "y", "z"]);

/** The data form of a `Material`. */
export const Material: Schema.Codec<MaterialData> = Schema.Union([
  Block.BlockState,
  Block.BlockState.fields.id,
  Schema.TaggedStruct("Mix", {
    entries: Schema.Array(Schema.Struct({ material: Schema.suspend((): Schema.Codec<MaterialData> => Material), weight: Schema.Finite })),
    grain: Schema.Finite,
    seed: Schema.Finite,
  }),
  Schema.TaggedStruct("Gradient", {
    axis: Axis,
    stops: Schema.Array(Schema.Struct({ at: Schema.Finite, material: Schema.suspend((): Schema.Codec<MaterialData> => Material) })),
    dither: Schema.Finite,
    seed: Schema.Finite,
  }),
]);

/** `entries` mixed by weight: `mix([["minecraft:stone_bricks", 6], ["minecraft:cracked_stone_bricks", 2]])`. */
export const mix = (
  entries: ReadonlyArray<readonly [Material, number]>,
  options?: { readonly grain?: number; readonly seed?: number },
): Mix => ({ _tag: "Mix", entries: Array.map(entries, ([material, weight]) => ({ material, weight })), grain: options?.grain ?? 1, seed: options?.seed ?? 0 });

/** `stops` along `axis`: `gradient("y", [[0, "minecraft:andesite"], [0.25, bricks]])`. */
export const gradient = (
  axis: "x" | "y" | "z",
  stops: ReadonlyArray<readonly [number, Material]>,
  options?: { readonly dither?: number; readonly seed?: number },
): Gradient => ({ _tag: "Gradient", axis, stops: Array.map(stops, ([at, material]) => ({ at, material })), dither: options?.dither ?? 0.08, seed: options?.seed ?? 0 });

/** Whether `material` varies by place, rather than being one block. */
export const isPalette = (material: MaterialData): material is Exclude<MaterialData, Block.BlockData> => !Predicate.isString(material) && "_tag" in material;

/** A number from 0 to 1 that only depends on the position and the seed. */
export const hash = (x: number, y: number, z: number, seed: number): number => {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x1b873593) ^ Math.imul(seed | 0, 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

const smooth = (t: number) => t * t * (3 - 2 * t);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Value noise from 0 to 1 in patches of `grain` blocks, the same at the same position and seed. */
export const noise = (x: number, y: number, z: number, grain: number, seed: number): number => {
  if (grain <= 1) return hash(x, y, z, seed);
  const fx = x / grain, fy = y / grain, fz = z / grain;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz);
  const tx = smooth(fx - x0), ty = smooth(fy - y0), tz = smooth(fz - z0);
  const corner = (dx: number, dy: number, dz: number) => hash(x0 + dx, y0 + dy, z0 + dz, seed);
  const value = lerp(
    lerp(lerp(corner(0, 0, 0), corner(1, 0, 0), tx), lerp(corner(0, 1, 0), corner(1, 1, 0), tx), ty),
    lerp(lerp(corner(0, 0, 1), corner(1, 0, 1), tx), lerp(corner(0, 1, 1), corner(1, 1, 1), tx), ty),
    tz,
  );
  // Value noise bunches around the middle; spread it back toward even, so weights mean what they say.
  const spread = (value - 0.5) * 1.9 + 0.5 + (hash(x, y, z, seed + 7) - 0.5) * 0.15;
  return Math.min(0.999999, Math.max(0, spread));
};

/** The box a shape covers, inclusive, in world blocks: where a gradient runs from 0 to 1. */
export interface Bounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

/** A material made ready to pick: the interned state at a world position. */
export type Picker = (x: number, y: number, z: number) => number;

const axisIndex = { x: 0, y: 1, z: 2 } as const;

/**
 * `material` as a function of the world position, over a shape that covers `bounds` (where gradients run). States are
 * interned once here, so picking costs a few multiplications and no allocation.
 */
export const picker = (material: MaterialData, bounds: Bounds): Picker => {
  if (!isPalette(material)) {
    const id = Block.intern(material);
    return () => id;
  }
  if (material._tag === "Mix") {
    const total = Array.reduce(material.entries, 0, (sum, entry) => sum + Math.max(0, entry.weight));
    const pickers = Array.map(material.entries, (entry) => picker(entry.material, bounds));
    const edges: Array<number> = [];
    let running = 0;
    for (const entry of material.entries) {
      running += Math.max(0, entry.weight) / (total === 0 ? 1 : total);
      edges.push(running);
    }
    const { grain, seed } = material;
    return (x, y, z) => {
      const roll = noise(x, y, z, grain, seed);
      for (let index = 0; index < edges.length; index++) if (roll < (edges[index] ?? 1)) return pickers[index]?.(x, y, z) ?? Block.air;
      return pickers[pickers.length - 1]?.(x, y, z) ?? Block.air;
    };
  }
  const axis = axisIndex[material.axis];
  const low = bounds.min[axis], high = bounds.max[axis];
  const span = Math.max(1, high - low);
  const stops = Array.map(material.stops, (stop) => ({ at: stop.at, pick: picker(stop.material, bounds) }));
  const { dither, seed } = material;
  return (x, y, z) => {
    const coordinate = axis === 0 ? x : axis === 1 ? y : z;
    const t = (coordinate - low) / span + (hash(x, y, z, seed) - 0.5) * 2 * dither;
    let chosen = stops[0];
    for (const stop of stops) if (t >= stop.at) chosen = stop;
    return chosen?.pick(x, y, z) ?? Block.air;
  };
};
