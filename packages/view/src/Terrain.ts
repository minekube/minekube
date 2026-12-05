import { Result } from "effect";
import type * as Assets from "./Assets.ts";
import type * as Atlas from "./Atlas.ts";
import * as BlockState from "./BlockState.ts";
import type * as Clock from "./Clock.ts";
import * as Environment from "./Environment.ts";
import * as Fluid from "./Fluid.ts";
import * as Lighter from "./Lighter.ts";
import * as Mesh from "./Mesh.ts";
import * as Model from "./Model.ts";
import * as Playback from "./Playback.ts";
import type * as Renderer from "./Renderer.ts";
import * as World from "./World.ts";

/**
 * The world a client sees, built from its world stream (`World`): the sections it sent, meshed the
 * way `ModelBlockRenderer` tesselates them. Faces the client hides next to a neighbor are left out
 * by the face masks it sends; corners are lit with ambient occlusion (`Lighter.smooth`) unless a
 * block gives off light or its model turns it off, flat otherwise; tints and model offsets are the
 * client's. A section is meshed again when it or a neighbor changes, nearest to the eye first,
 * within a time budget per frame.
 */

const air: Lighter.Facts = { lightEmission: 0, emissiveRendering: false, solidRender: false, lightPermeable: true, shadeBrightness: 1, fullBlock: false };

/** A block state of the stream, with what meshing needs of it worked out once. */
interface State {
  readonly facts: Lighter.Facts;
  readonly definition: BlockState.BlockStateJson | undefined;
  readonly parts: ReadonlyArray<BlockState.Part>;
  readonly multipart: boolean;
  /** Its variants, when each part has one: no random pick needed. */
  readonly fixed: ReadonlyArray<BlockState.Variant> | undefined;
  /** Every quad of every variant faces a neighbor: with all faces hidden, nothing shows. */
  readonly culled: boolean;
  /** Its fluid, with sprites as the atlas names them. */
  readonly fluid: World.FluidFacts | undefined;
}

/** A sprite as the atlas names it: without the default namespace. */
const atlasName = (name: string) => (name.startsWith("minecraft:") ? name.slice("minecraft:".length) : name);

/** Section coordinates as one exact number: x and z within ±2^21, y within ±2^8. */
const key = (x: number, y: number, z: number) => ((x + 0x200000) * 0x400000 + (z + 0x200000)) * 0x200 + (y + 0x100);

const direction = Object.fromEntries(Model.directions.map((name, index) => [name, index])) as Readonly<Record<Model.Direction, number>>;
const step: Readonly<Record<Model.Direction, readonly [number, number, number]>> = {
  down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0],
};

export interface Terrain {
  /** Takes a frame of the stream. */
  readonly apply: (frame: World.Frame) => void;
  /** Meshes sections that changed, nearest to `eye` first, for at most `budget` milliseconds. */
  readonly mesh: (eye: readonly [number, number, number], budget: number) => void;
  /** The meshes to draw; the same object for a section until it is meshed again. */
  readonly meshes: () => Iterable<Renderer.Placed>;
  /** The client's latest light, fog and shades, or noon until it sent them. */
  readonly environment: () => Environment.Environment;
  /** The client's view at browser time `now` (`performance.now()`), played back smoothly, if it sent one. */
  readonly view: (now?: number) => Renderer.View | undefined;
  /** Sections received and meshed, and how many wait to be meshed. */
  readonly stats: () => { readonly sections: number; readonly meshes: number; readonly waiting: number };
}

export const make = (assets: Assets.Assets, atlas: Atlas.Atlas, options: { readonly ambientOcclusion?: boolean; readonly clock?: Clock.Clock } = {}): Terrain => {
  const ambientOcclusion = options.ambientOcclusion ?? true;
  const states: Array<State> = [];
  const sections = new Map<number, World.Section>();
  const placed = new Map<number, Renderer.Placed>();
  const dirty = new Map<number, readonly [number, number, number]>();
  const baked = new WeakMap<BlockState.Variant, Model.BakedModel>();
  let environment: Environment.Environment = Environment.noon;
  const playback = Playback.make(options.clock);

  const bake = (variant: BlockState.Variant) => {
    let model = baked.get(variant);
    if (model === undefined) {
      model = Model.bake(Model.resolve(assets.models, variant.model), variant);
      baked.set(variant, model);
    }
    return model;
  };

  /** The section and its neighbors to mesh again: faces at a border are lit from across it. */
  const touch = (x: number, y: number, z: number) => {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const k = key(x + dx, y + dy, z + dz);
          if (sections.has(k)) dirty.set(k, [x + dx, y + dy, z + dz]);
        }
      }
    }
  };

  const apply = (frame: World.Frame) => {
    switch (frame._tag) {
      case "Hello":
        states.length = 0;
        sections.clear();
        placed.clear();
        dirty.clear();
        playback.clear();
        return;
      case "States":
        for (const facts of frame.states) {
          const fluid = facts.fluid === undefined ? undefined : {
            layer: facts.fluid.layer,
            still: atlasName(facts.fluid.still),
            flowing: atlasName(facts.fluid.flowing),
            overlay: facts.fluid.overlay === null ? null : atlasName(facts.fluid.overlay),
          };
          // A state whose models do not bake draws nothing, and keeps its number.
          const state = Result.try((): State => {
            const parsed = BlockState.parse(facts.state);
            const definition = parsed === undefined ? undefined : assets.blockstates.get(parsed.name);
            const parts = definition === undefined ? [] : BlockState.parts(definition, parsed?.properties ?? {});
            const fixed = parts.every((part) => part.length === 1) ? parts.map((part) => part[0]!) : undefined;
            const culled = parts.every((part) => part.every((variant) => bake(variant).quads.every((quad) => quad.cullface !== undefined)));
            return { facts, definition, parts, multipart: definition?.variants === undefined, fixed, culled, fluid };
          });
          if (Result.isFailure(state)) console.warn(`Terrain: ${facts.state} does not bake, it is not drawn`, state.failure);
          states.push(Result.isSuccess(state) ? state.success : { facts, definition: undefined, parts: [], multipart: false, fixed: [], culled: true, fluid });
        }
        return;
      case "Section":
        sections.set(key(frame.x, frame.y, frame.z), frame);
        touch(frame.x, frame.y, frame.z);
        return;
      case "Unload": {
        const k = key(frame.x, frame.y, frame.z);
        sections.delete(k);
        placed.delete(k);
        dirty.delete(k);
        return;
      }
      case "View":
        playback.push(frame, performance.now());
        return;
      case "Look": {
        const next = Environment.apply(environment, frame.change);
        const shadesChanged = JSON.stringify(next.shades) !== JSON.stringify(environment.shades);
        environment = next;
        if (shadesChanged) for (const section of sections.values()) dirty.set(key(section.x, section.y, section.z), [section.x, section.y, section.z]);
        return;
      }
      default:
        return;
    }
  };

  /** The section at `x, y, z` as a mesh at its origin. */
  const build = (sx: number, sy: number, sz: number): Renderer.Placed | undefined => {
    const section = sections.get(key(sx, sy, sz));
    if (section === undefined) return undefined;
    // The 27 sections around this one, for lighting across borders.
    const around: Array<World.Section | undefined> = [];
    for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) around.push(sections.get(key(sx + dx, sy + dy, sz + dz)));
    const ox = sx * 16, oy = sy * 16, oz = sz * 16;
    const locate = (x: number, y: number, z: number) => {
      const lx = x - ox, ly = y - oy, lz = z - oz;
      const s = around[((ly >> 4) + 1) * 9 + ((lz >> 4) + 1) * 3 + (lx >> 4) + 1];
      return s === undefined ? undefined : { s, index: ((ly & 15) * 16 + (lz & 15)) * 16 + (lx & 15) };
    };
    const level: Lighter.Level = {
      facts: (x, y, z) => {
        const found = locate(x, y, z);
        return found === undefined ? air : (states[World.at(found.s.blocks, found.index, 2)]?.facts ?? air);
      },
      brightness: (x, y, z) => {
        const found = locate(x, y, z);
        if (found === undefined) return 15 << 20;
        const light = World.at(found.s.light, found.index);
        return ((light & 15) << 4) | ((light >> 4) << 20);
      },
    };
    const tints = new Map(section.tints.map(([index, ...colors]) => [index!, colors]));
    const offsets = new Map(section.offsets.map(([index, x, y, z]) => [index!, [x!, y!, z!] as const]));
    const shades = environment.shades;
    // Fluids first, as `SectionCompiler` writes them before each block's model.
    const fluids = Fluid.blocks(section.fluids).flatMap((block) => {
      const fluid = states[World.at(section.blocks, block.index, 2)]?.fluid;
      return fluid === undefined ? [] : Fluid.quads(block, fluid, shades, block.index & 15, block.index >> 8, (block.index >> 4) & 15);
    });
    const blocks: Array<Mesh.Placed> = [];
    for (let index = 0; index < 4096; index++) {
      const state = states[World.at(section.blocks, index, 2)];
      if (state?.definition === undefined) continue;
      const mask = World.at(section.faces, index);
      if (mask === 0 && state.culled) continue;
      const lx = index & 15, lz = (index >> 4) & 15, ly = index >> 8;
      const x = ox + lx, y = oy + ly, z = oz + lz;
      const variants = state.fixed ?? BlockState.select(state.parts, state.multipart, BlockState.seed(x, y, z));
      if (variants.length === 0) continue;
      const models = variants.map(bake);
      const quads = models.flatMap((model) => model.quads.filter((quad) => quad.cullface === undefined || ((mask >> direction[quad.cullface]) & 1) === 1));
      if (quads.length === 0) continue;
      const facts = state.facts;
      const smooth = ambientOcclusion && facts.lightEmission === 0 && models[0]!.ambientOcclusion;
      const colors = tints.get(index);
      const offset = offsets.get(index) ?? [0, 0, 0];
      blocks.push({
        x: lx + offset[0], y: ly + offset[1], z: lz + offset[2],
        quads,
        tint: (tintIndex) => (colors?.[tintIndex] ?? -1) >>> 0,
        lit: (quad) => {
          if (smooth) return Lighter.smooth(level, facts, x, y, z, quad, shades);
          if (quad.cullface === undefined) return Lighter.flat(level, facts, x, y, z, quad, shades);
          // A face toward a neighbor: this block's state at the neighbor's position.
          const [dx, dy, dz] = step[quad.cullface];
          return Lighter.flat(level, facts, x, y, z, quad, shades, Lighter.lightCoords(level, facts, x + dx, y + dy, z + dz));
        },
      });
    }
    return { origin: [ox, oy, oz], layers: Mesh.build(atlas, blocks, fluids) };
  };

  const mesh = (eye: readonly [number, number, number], budget: number) => {
    if (dirty.size === 0) return;
    const started = performance.now();
    const distance = ([x, y, z]: readonly [number, number, number]) => (x * 16 + 8 - eye[0]) ** 2 + (y * 16 + 8 - eye[1]) ** 2 + (z * 16 + 8 - eye[2]) ** 2;
    const queue = [...dirty].sort(([, a], [, b]) => distance(a) - distance(b));
    for (const [k, [x, y, z]] of queue) {
      if (performance.now() - started >= budget) break;
      dirty.delete(k);
      // A section that does not mesh stays empty rather than stopping every other one.
      const result = Result.try(() => build(x, y, z));
      if (Result.isFailure(result)) console.warn(`Terrain: section ${x} ${y} ${z} does not mesh`, result.failure);
      const built = Result.isSuccess(result) ? result.success : undefined;
      if (built === undefined || built.layers.SOLID.quads + built.layers.CUTOUT.quads + built.layers.TRANSLUCENT.quads === 0) placed.delete(k);
      else placed.set(k, built);
    }
  };

  return {
    apply,
    mesh,
    meshes: () => placed.values(),
    environment: () => environment,
    view: (now = performance.now()) => playback.at(now),
    stats: () => ({ sections: sections.size, meshes: placed.size, waiting: dirty.size }),
  };
};
