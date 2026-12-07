import { Array, Hash, Order } from "effect";

// The hub's world, with no server in sight: a wide white plane in the sky, few and large forms on it. Players arrive
// at its middle, facing north along a channel of water to the door, a tall black frame standing in it, the sky inside.
// To the east a white volume. It is data, a function of the block coordinates, so the
// game generates it chunk by chunk with Minestom (`game.ts`) and Bun tests it (`World.test.ts`). Change it and save:
// the running hub builds it again, players on it.

/** A block as Minestom reads it (`Block.fromState`): its key and, in brackets, any properties. */
export type BlockState = string;

/** Blocks `from` (inclusive) to `to` (exclusive) on the y axis of one column, all of `block`. */
export interface Run {
  readonly from: number;
  readonly to: number;
  readonly block: BlockState;
}

/** The y of the plane: players stand one above. */
export const ground = 64;

/** Where players arrive: the plane's middle, facing north, along the channel to the gate. */
export const spawn = { x: 0.5, y: ground + 1, z: 0.5, yaw: 180, pitch: 0 } as const;

/** Below this height a player has fallen off the plane, and is brought back to `spawn`. */
export const fallen = ground - 24;

/** The plane reaches this far from its middle on both axes; beyond is the sky. */
export const reach = 44;

/** The chunks the plane lies in, which the game loads, and no other: around them is the void. */
export const chunks: ReadonlyArray<readonly [number, number]> = Array.flatMap(
  Array.range(Math.floor(-reach / 16), Math.floor(reach / 16)),
  (x) => Array.map(Array.range(Math.floor(-reach / 16), Math.floor(reach / 16)), (z) => [x, z] as const),
);

/** The door: a frame standing across the channel, its opening `width` wide and `height` tall, its middle `gate`. */
const door = { z: -22, depth: 2, width: 13, height: 20, frame: 2 } as const;
export const gate = { x: 0.5, y: ground + 1 + door.height / 2, z: door.z + 0.5 } as const;

/** The channel of water from the arrival to beyond the gate. */
const channel = { halfWidth: 2, from: -6, to: -34 } as const;

/** A box of one block, `from` to `to` inclusive on each axis. */
interface Box {
  readonly x: readonly [number, number];
  readonly z: readonly [number, number];
  readonly height: number;
  readonly block: BlockState;
}

/** The large forms: a white volume in the east. */
const forms: ReadonlyArray<Box> = [
  { x: [20, 31], z: [-20, -9], height: 13, block: "minecraft:smooth_quartz" },
];

const inside = (value: number, [from, to]: readonly [number, number]) => from <= value && value <= to;

/** The plane's surface at the column: white concrete in tiles of twelve, their seams warmer quartz. */
const surface = (x: number, z: number): BlockState =>
  ((x % 12) + 12) % 12 === 6 || ((z % 12) + 12) % 12 === 6 ? "minecraft:smooth_quartz" : "minecraft:white_concrete";

/** The column at `x`, `z` as runs of blocks from the bottom up, air left out: nothing beyond the plane. */
export const column = (x: number, z: number): ReadonlyArray<Run> => {
  if (Math.abs(x) > reach || Math.abs(z) > reach) return [];
  const blocks = new Map<number, BlockState>();
  const water = Math.abs(x) <= channel.halfWidth && z <= channel.from && z >= channel.to;
  if (water) {
    blocks.set(ground - 1, "minecraft:black_concrete");
    blocks.set(ground, "minecraft:water");
  } else {
    blocks.set(ground, surface(x, z));
  }
  const half = (door.width - 1) / 2;
  if (z <= door.z && z > door.z - door.depth && Math.abs(x) <= half + door.frame) {
    const post = Math.abs(x) > half;
    const top = ground + door.height + door.frame;
    for (const y of Array.range(post ? ground : ground + door.height + 1, top)) blocks.set(y, "minecraft:black_concrete");
  }
  for (const form of forms) {
    if (inside(x, form.x) && inside(z, form.z)) {
      for (const y of Array.range(ground + 1, ground + form.height)) blocks.set(y, form.block);
    }
  }
  // Runs of the same block, bottom up.
  const runs: Run[] = [];
  for (const y of Array.sort(Array.fromIterable(blocks.keys()), Order.Number)) {
    const block = blocks.get(y) ?? "minecraft:air";
    const last = runs.at(-1);
    if (last !== undefined && last.block === block && last.to === y) runs[runs.length - 1] = { ...last, to: y + 1 };
    else runs.push({ from: y, to: y + 1, block });
  }
  return runs;
};

/**
 * Identifies this world: it changes when any block of it does. The game keeps it on its instance, so a new revision
 * builds the world again only when it changed.
 */
export const design = Array.reduce(
  Array.flatMap(Array.range(-reach, reach), (x) => Array.map(Array.range(-reach, reach), (z) => [x, z] as const)),
  Hash.number(0),
  (hash, [x, z]) => Array.reduce(column(x, z), hash, (inner, run) => Hash.combine(inner)(Hash.string(`${x},${z},${run.from},${run.to},${run.block}`))),
);
