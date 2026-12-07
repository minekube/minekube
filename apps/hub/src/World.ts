import { Array, Hash, Order } from "effect";

// The hub's world, with no server in sight: an island floating in the sky, a plaza at its middle where players
// arrive, under a pavilion with lanterns, paths to its edges, cherry and oak trees, grass and flowers. It is data, a
// function of the block coordinates, so the game generates it chunk by chunk with Minestom (`game.ts`) and Bun tests
// it (`World.test.ts`). Change it and save: the running hub builds it again, players on it.

/** A block as Minestom reads it (`Block.fromState`): its key and, in brackets, any properties. */
export type BlockState = string;

/** Blocks `from` (inclusive) to `to` (exclusive) on the y axis of one column, all of `block`. */
export interface Run {
  readonly from: number;
  readonly to: number;
  readonly block: BlockState;
}

/** The y of the island's surface: grass and the plaza are at this height, players stand one above. */
export const ground = 64;

/** Where players arrive: on the plaza's middle, facing north, through the pavilion to the welcome. */
export const spawn = { x: 0.5, y: ground + 1, z: 0.5, yaw: 180, pitch: 0 } as const;

/** Below this height a player has fallen off the island, and is brought back to `spawn`. */
export const fallen = ground - 24;

/** Where the welcome floats: above the north path, framed by the pavilion's posts as seen from `spawn`. */
export const welcome = { x: 0.5, y: ground + 3, z: -10.5 } as const;

/** The island's radius in the direction `angle` (radians): a wavy outline between about 26 and 36 blocks. */
const radiusAt = (angle: number) => 31 + 2.5 * Math.sin(3 * angle + 0.4) + 1.8 * Math.sin(5 * angle + 1.3) + 1.2 * Math.sin(8 * angle + 2.1);

/** The widest the island gets, rounded up: no block lies further from its middle. */
export const reach = 37;

/** The chunks the island lies in, which the game loads, and no other: around them is the void. */
export const chunks: ReadonlyArray<readonly [number, number]> = Array.flatMap(
  Array.range(Math.floor(-reach / 16), Math.floor(reach / 16)),
  (x) => Array.map(Array.range(Math.floor(-reach / 16), Math.floor(reach / 16)), (z) => [x, z] as const),
);

/** A number in [0, 1) that stays the same for the same column and `salt`: where grass, flowers and stones go. */
const noise = (x: number, z: number, salt: number) => {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(z, 0x165667b1) ^ Math.imul(salt, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
};

/** How far the column is from the middle of the plaza, the block at x 0, z 0. */
const distance = (x: number, z: number) => Math.hypot(x, z);

/** Whether the column is on one of the four paths from the plaza to the island's edge. */
const onPath = (x: number, z: number, edge: number) => {
  const r = distance(x, z);
  return r > 9.6 && r < edge - 2.5 && (Math.abs(x) <= 1 || Math.abs(z) <= 1);
};

/** The plaza's floor at the column, from its middle out: a sea lantern, prismarine rings and spokes, quartz. */
const plaza = (x: number, z: number): BlockState | undefined => {
  const r = distance(x, z);
  if (r <= 1.5) return "minecraft:sea_lantern";
  if (r <= 2.6) return "minecraft:dark_prismarine";
  if (r <= 7.6) return x === 0 || z === 0 ? "minecraft:prismarine_bricks" : "minecraft:quartz_bricks";
  if (r <= 8.7) return "minecraft:prismarine_bricks";
  if (r <= 9.6) return "minecraft:polished_andesite";
  return undefined;
};

/** The pavilion over the plaza: a post at each corner, beams between them, lanterns hanging from the beams. */
const pavilion = 6;
const pavilionBlocks = (x: number, z: number): ReadonlyArray<readonly [number, BlockState]> => {
  const ax = Math.abs(x);
  const az = Math.abs(z);
  if (ax === pavilion && az === pavilion) {
    return [
      ...Array.map(Array.range(ground + 1, ground + 4), (y) => [y, "minecraft:quartz_pillar"] as const),
      [ground + 5, "minecraft:chiseled_quartz_block"],
      [ground + 6, "minecraft:lantern"],
    ];
  }
  const onBeam = (ax === pavilion && az < pavilion) || (az === pavilion && ax < pavilion);
  if (!onBeam) return [];
  const beam = [ground + 5, "minecraft:smooth_quartz_slab[type=bottom]"] as const;
  const middle = (ax === pavilion && z === 0) || (az === pavilion && x === 0);
  return middle ? [[ground + 4, "minecraft:lantern[hanging=true]"], beam] : [beam];
};

/** A tree: where its trunk stands, and its kind. */
interface Tree {
  readonly x: number;
  readonly z: number;
  readonly kind: "cherry" | "oak";
}

/** The trees, away from the plaza and the paths. */
export const trees: ReadonlyArray<Tree> = [
  { x: 14, z: 9, kind: "cherry" },
  { x: -12, z: 15, kind: "cherry" },
  { x: -17, z: -8, kind: "oak" },
  { x: 11, z: -16, kind: "cherry" },
  { x: 21, z: -6, kind: "oak" },
  { x: -6, z: 23, kind: "oak" },
  { x: 6, z: 19, kind: "cherry" },
  { x: -21, z: 5, kind: "cherry" },
  { x: -9, z: -20, kind: "oak" },
  { x: 18, z: 18, kind: "oak" },
];

const trunkHeight = 5;

/** The leaves of a tree at each height above its trunk's foot, as the radius they reach out to. */
const crown: ReadonlyArray<readonly [number, number]> = [[3, 2.5], [4, 2.9], [5, 2.4], [6, 1.5]];

/** What a tree puts into the column at `dx`, `dz` from its trunk: the trunk, its leaves. */
const treeBlocks = (tree: Tree, dx: number, dz: number): ReadonlyArray<readonly [number, BlockState]> => {
  const log = tree.kind === "cherry" ? "minecraft:cherry_log" : "minecraft:oak_log";
  const leaves = tree.kind === "cherry" ? "minecraft:cherry_leaves[persistent=true]" : "minecraft:oak_leaves[persistent=true]";
  const trunk = dx === 0 && dz === 0;
  const r = distance(dx, dz);
  return [
    ...(trunk ? Array.map(Array.range(ground + 1, ground + trunkHeight), (y) => [y, log] as const) : []),
    ...Array.flatMap(crown, ([above, reachOut]) => {
      const y = ground + 1 + above;
      if (trunk && above < trunkHeight) return [];
      // The crown's rim is ragged: its outermost leaves are there in some columns only.
      return r <= reachOut - 0.6 || (r <= reachOut && noise(tree.x + dx, tree.z + dz, y) < 0.5) ? [[y, leaves] as const] : [];
    }),
  ];
};

/** The flowers and grass on the island's grass, by the column's noise. */
const flowers: ReadonlyArray<BlockState> = ["minecraft:dandelion", "minecraft:poppy", "minecraft:cornflower", "minecraft:azure_bluet", "minecraft:oxeye_daisy"];

/** What grows on a grass column: short grass, a flower, petals under a cherry tree, or nothing. */
const growth = (x: number, z: number): BlockState | undefined => {
  const underCherry = Array.some(trees, (tree) => tree.kind === "cherry" && distance(x - tree.x, z - tree.z) <= 3.5);
  const roll = noise(x, z, 1);
  if (underCherry && roll < 0.45) return `minecraft:pink_petals[flower_amount=${1 + Math.floor(noise(x, z, 2) * 4)},facing=${["north", "east", "south", "west"][Math.floor(noise(x, z, 3) * 4)] ?? "north"}]`;
  if (roll < 0.2) return "minecraft:short_grass";
  if (roll < 0.235) return flowers[Math.floor(noise(x, z, 4) * flowers.length)];
  return undefined;
};

/**
 * The column at `x`, `z` as runs of blocks from the bottom up, air left out: nothing outside the island. Its middle
 * is thick, its rim a few blocks; under the grass lie dirt, stone and andesite.
 */
export const column = (x: number, z: number): ReadonlyArray<Run> => {
  const edge = radiusAt(Math.atan2(z, x));
  const r = distance(x, z);
  if (r >= edge) return [];
  const depth = 2 + Math.round((1 - (r / edge) ** 2) * 17 + noise(x, z, 5) * 3);
  const bottom = ground - depth;
  const blocks = new Map<number, BlockState>();
  for (let y = bottom; y < ground; y++) {
    blocks.set(y, y >= ground - 3 ? "minecraft:dirt" : y < bottom + 2 ? "minecraft:andesite" : "minecraft:stone");
  }
  const floor = plaza(x, z);
  const path = onPath(x, z, edge);
  blocks.set(ground, floor ?? (path ? "minecraft:dirt_path" : "minecraft:grass_block"));
  const features = [
    ...pavilionBlocks(x, z),
    ...Array.flatMap(trees, (tree) => (Math.abs(x - tree.x) <= 3 && Math.abs(z - tree.z) <= 3 ? treeBlocks(tree, x - tree.x, z - tree.z) : [])),
  ];
  for (const [y, block] of features) blocks.set(y, block);
  if (floor === undefined && !path && !blocks.has(ground + 1)) {
    const grown = growth(x, z);
    if (grown !== undefined) blocks.set(ground + 1, grown);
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
