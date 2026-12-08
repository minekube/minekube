import { Array, Effect, Record, Result, String } from "effect";
import { dual } from "effect/Function";
import type * as Assets from "./Assets.ts";
import type * as Atlas from "./Atlas.ts";
import * as BlockState from "./BlockState.ts";
import type * as Environment from "./Environment.ts";
import * as Fluid from "./Fluid.ts";
import * as Lighter from "./Lighter.ts";
import * as Mesh from "./Mesh.ts";
import * as Model from "./Model.ts";
import * as World from "./World.ts";

/**
 * Meshes a section of the world stream the way `ModelBlockRenderer` tesselates it. Faces the client
 * hides next to a neighbor are left out by the face masks it sends; corners are lit with ambient
 * occlusion (`Lighter.smooth`) unless a block gives off light or its model turns it off, flat
 * otherwise; tints and model offsets are the client's. A job carries the section and the 26 around
 * it, so meshing needs nothing else of the world: it runs the same in a worker (`serve`, `pool`) as
 * on the page.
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
const atlasName = (name: string) => (String.startsWith(name, "minecraft:") ? String.slice(name, "minecraft:".length) : name);

/** Each direction's index in `Model.directions`. */
const direction: Readonly<Record<Model.Direction, number>> = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };
const step: Readonly<Record<Model.Direction, readonly [number, number, number]>> = {
  down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0],
};

/** What meshing reads of the JAR. */
export type Models = Pick<Assets.Assets, "blockstates" | "models">;

export interface Options {
  /** Smooth light with ambient occlusion where the client uses it; flat light everywhere without. */
  readonly ambientOcclusion?: boolean;
}

/** A section to mesh: where it is, it and the 26 around it (x fastest, then z, then y), and the shades to light it with. */
export interface Job {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly around: ReadonlyArray<World.Section | undefined>;
  readonly shades: Environment.Shades;
}

export interface Mesher {
  /** Takes the next block states of the stream (`States`), numbered on from those before. */
  readonly states: (facts: ReadonlyArray<World.StateFacts>) => void;
  /** Forgets every block state, for a new stream (`Hello`). */
  readonly clear: () => void;
  /** The section's mesh at its origin. */
  readonly build: (job: Job) => Mesh.Layers;
}

const isModels = (value: unknown) => typeof value === "object" && value !== null && "blockstates" in value && "models" in value;

export const make: {
  (atlas: Atlas.Layout, options?: Options): (assets: Models) => Mesher;
  (assets: Models, atlas: Atlas.Layout, options?: Options): Mesher;
} = dual((args) => isModels(args[0]), (assets: Models, atlas: Atlas.Layout, options: Options = {}): Mesher => {
  const ambientOcclusion = options.ambientOcclusion ?? true;
  const states: Array<State> = [];
  const baked = new WeakMap<BlockState.Variant, Model.BakedModel>();

  const bake = (variant: BlockState.Variant) => {
    let model = baked.get(variant);
    if (model === undefined) {
      model = Model.bake(Model.resolve(assets.models, variant.model), variant);
      baked.set(variant, model);
    }
    return model;
  };

  const add = (all: ReadonlyArray<World.StateFacts>) => {
    for (const facts of all) {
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
        const fixed = Array.every(parts, (part) => part.length === 1) ? Array.map(parts, (part) => part[0]) : undefined;
        const culled = Array.every(parts, (part) => Array.every(part, (variant) => Array.every(bake(variant).quads, (quad) => quad.cullface !== undefined)));
        return { facts, definition, parts, multipart: definition?.variants === undefined, fixed, culled, fluid };
      });
      if (Result.isFailure(state)) Effect.runSync(Effect.logWarning(`Mesher: ${facts.state} does not bake, it is not drawn`, state.failure));
      states.push(Result.isSuccess(state) ? state.success : { facts, definition: undefined, parts: [], multipart: false, fixed: [], culled: true, fluid });
    }
  };

  const build = ({ x: sx, y: sy, z: sz, around, shades }: Job): Mesh.Layers => {
    const section = around[13];
    // The pool and the page build only sections they hold.
    if (section === undefined) throw new Error(`Section ${sx} ${sy} ${sz} is not in its job`);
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
    const tints = new Map(Array.map(section.tints, ([index, ...colors]) => [index, colors]));
    const offsets = new Map(Array.map(section.offsets, ([index, x, y, z]) => [index, [x, y, z] as const]));
    // Fluids first, as `SectionCompiler` writes them before each block's model.
    const fluids = Array.flatMap(Fluid.blocks(section.fluids), (block) => {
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
      const models = Array.map(variants, bake);
      const quads = Array.flatMap(models, (model) => Array.filter(model.quads, (quad) => quad.cullface === undefined || ((mask >> direction[quad.cullface]) & 1) === 1));
      if (quads.length === 0) continue;
      const facts = state.facts;
      const smooth = ambientOcclusion && facts.lightEmission === 0 && models[0].ambientOcclusion;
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
    return Mesh.build(atlas, blocks, fluids);
  };

  return { states: add, clear: () => void (states.length = 0), build };
});

/** What the page sends a mesher worker, in order. */
type Request =
  | { readonly _tag: "Init"; readonly assets: Models; readonly atlas: Atlas.Layout; readonly options: Options }
  | { readonly _tag: "States"; readonly states: ReadonlyArray<World.StateFacts> }
  | { readonly _tag: "Clear" }
  | { readonly _tag: "Build"; readonly id: number; readonly job: Job };

/** A worker's answer to `Build`: the mesh, or why there is none. */
type Reply = { readonly id: number; readonly layers: Mesh.Layers } | { readonly id: number; readonly error: string };

const buffers = (layers: Mesh.Layers): Array<ArrayBuffer> =>
  Array.flatMap(Record.values(layers), (mesh) => [mesh.vertices, mesh.indices.buffer]);

/** The worker's global scope, which the DOM lib of this program does not describe. */
declare const self: { onmessage: ((event: MessageEvent<Request>) => void) | null; postMessage(message: Reply, transfer: Array<Transferable>): void };

/** Runs a mesher in this worker for the page's `pool`: the entry of a worker script calls it. */
export const serve = () => {
  let mesher: Mesher | undefined;
  self.onmessage = ({ data: request }) => {
    switch (request._tag) {
      case "Init":
        mesher = make(request.assets, request.atlas, request.options);
        return;
      case "States":
        mesher?.states(request.states);
        return;
      case "Clear":
        mesher?.clear();
        return;
      case "Build": {
        const result = Result.try(() => {
          if (mesher === undefined) throw new Error("The mesher got Build before Init");
          return mesher.build(request.job);
        });
        if (Result.isSuccess(result)) self.postMessage({ id: request.id, layers: result.success }, buffers(result.success));
        else self.postMessage({ id: request.id, error: globalThis.String(result.failure) }, []);
        return;
      }
    }
  };
};

export interface Pool {
  /** Hands on the next block states of the stream. */
  readonly states: (facts: ReadonlyArray<World.StateFacts>) => void;
  /** Forgets every block state. */
  readonly clear: () => void;
  /** Meshes `job` on the least busy worker and calls `done` with the mesh, or the error. */
  readonly build: (job: Job, done: (result: Result.Result<Mesh.Layers, string>) => void) => void;
  /** Jobs handed out and not answered yet. */
  readonly busy: () => number;
  readonly size: number;
  readonly close: () => void;
}

/** `size` workers made by `create` (each running `serve`), meshing with the JAR's models and the atlas' layout. */
export const pool: {
  (size: number, assets: Models, atlas: Atlas.Layout, options?: Options): (create: () => Worker) => Pool;
  (create: () => Worker, size: number, assets: Models, atlas: Atlas.Layout, options?: Options): Pool;
} = dual((args) => typeof args[0] === "function", (create: () => Worker, size: number, assets: Models, atlas: Atlas.Layout, options: Options = {}): Pool => {
  const waiting = new Map<number, (result: Result.Result<Mesh.Layers, string>) => void>();
  const workers = Array.makeBy(size, () => {
    const worker = { worker: create(), busy: 0 };
    worker.worker.onmessage = ({ data: reply }: MessageEvent<Reply>) => {
      worker.busy--;
      const done = waiting.get(reply.id);
      waiting.delete(reply.id);
      done?.("layers" in reply ? Result.succeed(reply.layers) : Result.fail(reply.error));
    };
    const init: Request = { _tag: "Init", assets: { blockstates: assets.blockstates, models: assets.models }, atlas, options };
    worker.worker.postMessage(init);
    return worker;
  });
  const all = (request: Request) => Array.forEach(workers, ({ worker }) => worker.postMessage(request));
  let next = 0;
  return {
    states: (states) => all({ _tag: "States", states }),
    clear: () => all({ _tag: "Clear" }),
    build: (job, done) => {
      const worker = Array.reduce(workers, workers[0], (least, worker) => (worker.busy < least.busy ? worker : least));
      const id = next++;
      waiting.set(id, done);
      worker.busy++;
      const request: Request = { _tag: "Build", id, job };
      worker.worker.postMessage(request);
    },
    busy: () => waiting.size,
    size,
    close: () => Array.forEach(workers, ({ worker }) => worker.terminate()),
  };
});
