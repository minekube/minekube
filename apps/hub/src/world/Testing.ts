import { Array, Schema } from "effect";
import { Locator } from "effect/ui/testing";
import * as Block from "./Block.ts";
import * as Raster from "./Raster.ts";
import * as Shapes from "./Shapes.ts";
import * as World from "./World.ts";

// Locators for world views in Scenes: what a view places, without a server. `compose` builds the world a rendered
// tree describes, the way the host does (shapes in document order, regions, masks); `blockAt` and `count` read it, and
// `at` finds the element that shows a block, so a Scene fires an event there:
//
//   const s = yield* Scene.make(Hall, {})
//   expect(Testing.blockAt(s.root, 0, 64, 0)).toBe("minecraft:calcite")
//   s.fire(Testing.at(0, 65, -40), "click", { player, position: { x: 0, y: 65, z: -40 }, face: "up", hand: "main" })

/** The world a tree describes. */
export interface Composed<N> {
  /** The state at a block as Minecraft writes it, `minecraft:air` where nothing is. */
  readonly blockAt: (x: number, y: number, z: number) => string;
  /** The interned state at a block (`Block.keyOf`). */
  readonly stateAt: (x: number, y: number, z: number) => number;
  /** The shape that placed the block, undefined where none did. */
  readonly elementAt: (x: number, y: number, z: number) => N | undefined;
  /** Every section with blocks, composed. */
  readonly sections: ReadonlyMap<number, Uint16Array>;
}

const isRegion = Schema.is(World.RegionProps);
const isMask = Schema.is(World.Mask);

/** Composes the world under `root`, a rendered tree (a Scene's `root`, or the host's container). */
export const compose = <N extends Locator.Node>(root: N): Composed<N> => {
  const placed: Array<{ readonly node: N; readonly raster: Raster.Raster; readonly masks: ReadonlyArray<World.Mask> }> = [];
  const visit = (node: N, transform: Raster.Transform, masks: ReadonlyArray<World.Mask>) => {
    const props = node.props ?? {};
    let inner = transform;
    let innerMasks = masks;
    if (node.tag === "region" && isRegion(props)) {
      const at = props.at ?? { x: 0, y: 0, z: 0 };
      const turns = (props.turns ?? 0) + (props.mirror === "z" ? 2 : 0);
      inner = Raster.compose(transform, { orientation: Block.orientation(turns, props.mirror !== undefined), x: at.x, y: at.y, z: at.z });
    } else if (node.tag === "replace" && isMask(props["mask"])) innerMasks = [...masks, props["mask"]];
    else if (node.tag !== undefined && Array.contains(World.shapes, node.tag)) {
      placed.push({ node, raster: Shapes.rasterize(node.tag, props, transform), masks });
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- a Locator.Node's children are of its own kind, which its type does not carry
    for (const child of node.children ?? []) visit(child as N, inner, innerMasks);
  };
  visit(root, Raster.identity, []);
  const sections = new Map<number, Uint16Array>();
  const owners = new Map<number, Array<N | undefined>>();
  for (const { node, raster, masks } of placed) {
    const tests = Array.map(masks, (mask) => (below: number) =>
      mask._tag === "Air"
        ? below === Block.none || below === Block.air
        : mask._tag === "Solid"
        ? below !== Block.none && below !== Block.air
        : Array.some(mask.blocks, (block) => (block.properties === undefined ? Block.stateOf(below).id === block.id : Block.intern(block) === below)));
    for (const [key, section] of raster) {
      let blocks = sections.get(key);
      let owner = owners.get(key);
      if (blocks === undefined || owner === undefined) {
        blocks = new Uint16Array(Raster.cells);
        owner = new globalThis.Array<N | undefined>(Raster.cells);
        sections.set(key, blocks);
        owners.set(key, owner);
      }
      for (let at = 0; at < section.cells.length; at++) {
        const cell = section.cells[at];
        const below = blocks[cell];
        if (!Array.every(tests, (test) => test(below))) continue;
        blocks[cell] = section.values[at];
        owner[cell] = node;
      }
    }
  }
  const stateAt = (x: number, y: number, z: number) => {
    const state = sections.get(Raster.keyOfBlock(x, y, z))?.[Raster.cellOf(x, y, z)] ?? Block.none;
    return state === Block.none ? Block.air : state;
  };
  return {
    stateAt,
    blockAt: (x, y, z) => Block.keyOf(stateAt(x, y, z)),
    elementAt: (x, y, z) => owners.get(Raster.keyOfBlock(x, y, z))?.[Raster.cellOf(x, y, z)],
    sections,
  };
};

/** The state at a block in the world under `root`, as Minecraft writes it. */
export const blockAt = (root: Locator.Node, x: number, y: number, z: number): string => compose(root).blockAt(x, y, z);

/**
 * How many blocks of `block` the world under `root` has between two corners, inclusive. A block without properties
 * counts in any state.
 */
export const count = (root: Locator.Node, block: Block.Block, from: World.Vec3, to: World.Vec3): number => {
  const world = compose(root);
  const wanted = typeof block === "string" ? { id: block, properties: undefined } : block;
  const exact = wanted.properties === undefined ? undefined : Block.intern(wanted);
  let total = 0;
  for (let y = Math.min(from.y, to.y); y <= Math.max(from.y, to.y); y++) {
    for (let z = Math.min(from.z, to.z); z <= Math.max(from.z, to.z); z++) {
      for (let x = Math.min(from.x, to.x); x <= Math.max(from.x, to.x); x++) {
        const state = world.stateAt(x, y, z);
        if (exact === undefined ? Block.stateOf(state).id === wanted.id : state === exact) total++;
      }
    }
  }
  return total;
};

/** The element that shows the block at `x`, `y`, `z`: a Scene's `fire` there reaches it, or the nearest around it that handles the event. */
export const at = (x: number, y: number, z: number): Locator.Locator =>
  Locator.make(`the block at ${x} ${y} ${z}`, (root) => Array.fromNullishOr(compose(root).elementAt(x, y, z)));
