import { Effect, Equal, Result } from "effect";
import { dual } from "effect/Function";
import type * as Assets from "./Assets.ts";
import * as Atlas from "./Atlas.ts";
import type * as Clock from "./Clock.ts";
import * as Environment from "./Environment.ts";
import type * as Mesh from "./Mesh.ts";
import * as Mesher from "./Mesher.ts";
import * as Playback from "./Playback.ts";
import * as Weather from "./Weather.ts";
import type * as Renderer from "./Renderer.ts";
import type * as World from "./World.ts";

/**
 * The world a client sees, built from its world stream (`World`): the sections it sent, meshed the
 * way the client tesselates them (`Mesher`). A section is meshed again when it or a neighbor
 * changes, nearest to the eye first: in workers when the page gives some, so that the page only
 * uploads and draws, or within a time budget per frame on the page.
 */

/** Section coordinates as one exact number: x and z within ±2^21, y within ±2^8. */
const key = (x: number, y: number, z: number) => ((x + 0x200000) * 0x400000 + (z + 0x200000)) * 0x200 + (y + 0x100);

export interface Terrain {
  /** Takes a frame of the stream. */
  readonly apply: (frame: World.Frame) => void;
  /**
   * Meshes sections that changed, nearest to `eye` first: hands as many to the workers as they
   * take, or meshes on the page for at most `budget` milliseconds.
   */
  readonly mesh: (eye: readonly [number, number, number], budget: number) => void;
  /** The meshes to draw; the same object for a section until it is meshed again. */
  readonly meshes: () => Iterable<Renderer.Placed>;
  /** The client's latest light, fog and shades, or noon until it sent them. */
  readonly environment: () => Environment.Environment;
  /** The client's view at browser time `now` (`performance.now()`), played back smoothly, if it sent one. */
  readonly view: (now?: number) => Renderer.View | undefined;
  /** Sections received and meshed, and how many wait to be meshed (with those in a worker). */
  readonly stats: () => { readonly sections: number; readonly meshes: number; readonly waiting: number };
  /** The rain and snow the client last said it draws. */
  readonly weather: () => Weather.State;
  /** Stops the workers. */
  readonly close: () => void;
}

export interface Options extends Mesher.Options {
  readonly clock?: Clock.Clock;
  /**
   * Makes a worker that runs `Mesher.serve`, to mesh off the page; `workers` of them (by default
   * one fewer than the cores, at most four).
   */
  readonly worker?: () => Worker;
  readonly workers?: number;
}

export const make: {
  (atlas: Atlas.Atlas, options?: Options): (assets: Assets.Assets) => Terrain;
  (assets: Assets.Assets, atlas: Atlas.Atlas, options?: Options): Terrain;
} = dual((args) => typeof args[0] === "object" && args[0] !== null && "blockstates" in args[0], (assets: Assets.Assets, atlas: Atlas.Atlas, options: Options = {}): Terrain => {
  const sections = new Map<number, World.Section>();
  const placed = new Map<number, Renderer.Placed>();
  const dirty = new Map<number, readonly [number, number, number]>();
  /** Sections in a worker now, and the stream they were sent from (a `Hello` starts another). */
  const meshing = new Set<number>();
  let generation = 0;
  let environment: Environment.Environment = Environment.noon;
  const playback = Playback.make(options.clock);
  const weather = Weather.follow();
  const mesherOptions = options.ambientOcclusion === undefined ? {} : { ambientOcclusion: options.ambientOcclusion };
  const size = options.workers ?? Math.max(1, Math.min(4, (globalThis.navigator?.hardwareConcurrency ?? 2) - 1));
  const pool = options.worker === undefined ? undefined : Mesher.pool(options.worker, size, assets, Atlas.layout(atlas), mesherOptions);
  const local = pool === undefined ? Mesher.make(assets, atlas, mesherOptions) : undefined;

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
        sections.clear();
        placed.clear();
        dirty.clear();
        meshing.clear();
        generation++;
        playback.clear();
        weather.clear();
        pool?.clear();
        local?.clear();
        return;
      case "States":
        pool?.states(frame.states);
        local?.states(frame.states);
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
      case "Weather":
        weather.apply(frame);
        return;
      case "Look": {
        const next = Environment.apply(environment, frame.change);
        const shadesChanged = !Equal.equals(next.shades, environment.shades);
        environment = next;
        if (shadesChanged) for (const section of sections.values()) dirty.set(key(section.x, section.y, section.z), [section.x, section.y, section.z]);
        return;
      }
      default:
        return;
    }
  };

  /** The section at `x, y, z` and the 26 around it, for lighting across borders. */
  const job = (x: number, y: number, z: number): Mesher.Job => {
    const around: Array<World.Section | undefined> = [];
    for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) around.push(sections.get(key(x + dx, y + dy, z + dz)));
    return { x, y, z, around, shades: environment.shades };
  };

  /** Takes a section's mesh, or leaves it empty when it does not mesh, rather than stopping every other one. */
  const done = (k: number, [x, y, z]: readonly [number, number, number], result: Result.Result<Mesh.Layers, unknown>) => {
    if (Result.isFailure(result)) Effect.runSync(Effect.logWarning(`Terrain: section ${x} ${y} ${z} does not mesh`, result.failure));
    const layers = Result.isSuccess(result) ? result.success : undefined;
    if (layers === undefined || layers.SOLID.quads + layers.CUTOUT.quads + layers.TRANSLUCENT.quads === 0) placed.delete(k);
    else placed.set(k, { origin: [x * 16, y * 16, z * 16], layers });
  };

  /** The dirty sections in the order to mesh them, from the last frame's eye; the workers take from it as they finish. */
  let queue: Array<readonly [number, readonly [number, number, number]]> = [];
  let taken = 0;
  const pump = () => {
    if (pool === undefined) return;
    // Two jobs a worker, so none waits for the page between two; a section once at a time.
    while (taken < queue.length && pool.busy() < pool.size * 2) {
      const [k, at] = queue[taken++];
      if (!dirty.has(k) || meshing.has(k)) continue;
      dirty.delete(k);
      meshing.add(k);
      const sent = generation;
      pool.build(job(...at), (result) => {
        if (sent !== generation) return;
        meshing.delete(k);
        if (sections.has(k)) done(k, at, result);
        pump();
      });
    }
  };

  const mesh = (eye: readonly [number, number, number], budget: number) => {
    if (dirty.size === 0) return;
    const distance = ([x, y, z]: readonly [number, number, number]) => (x * 16 + 8 - eye[0]) ** 2 + (y * 16 + 8 - eye[1]) ** 2 + (z * 16 + 8 - eye[2]) ** 2;
    const sorted = [...dirty].sort(([, a], [, b]) => distance(a) - distance(b));
    // With a pool, it meshes; without, the local mesher.
    if (local === undefined) {
      queue = sorted;
      taken = 0;
      pump();
      return;
    }
    const started = performance.now();
    for (const [k, at] of sorted) {
      if (performance.now() - started >= budget) break;
      dirty.delete(k);
      if (sections.has(k)) done(k, at, Result.try(() => local.build(job(...at))));
    }
  };

  return {
    apply,
    mesh,
    meshes: () => placed.values(),
    environment: () => environment,
    view: (now = performance.now()) => playback.at(now),
    stats: () => ({ sections: sections.size, meshes: placed.size, waiting: dirty.size + meshing.size }),
    weather: weather.state,
    close: () => pool?.close(),
  };
});
