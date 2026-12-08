import { Array, Effect, Schema } from "effect";
import * as ViewWorld from "../../../../../../packages/sdk/view/src/World.ts";
import * as Block from "../../../src/world/Block.ts";
import * as Raster from "../../../src/world/Raster.ts";
import type * as Facts from "./Facts.ts";

// A composed world as the world stream a client would send for it (`@minekube/view`'s `World.ts`): its states with
// their facts, and every section around it with the faces that show, light and tints. Light is worked out here the way
// the game spreads it, simplified: sky light falls straight down until a block stops it and spreads one less per
// block, block light spreads from what glows; full opaque blocks, stairs and slabs stop both.

export interface Bounds {
  readonly min: { readonly x: number; readonly y: number; readonly z: number };
  readonly max: { readonly x: number; readonly y: number; readonly z: number };
}

/** The blocks the composed sections span, inclusive. */
export const bounds = (sections: ReadonlyMap<number, Uint16Array>): Bounds | undefined => {
  let min: [number, number, number] | undefined;
  let max: [number, number, number] = [0, 0, 0];
  for (const [key, blocks] of sections) {
    const [sx, sy, sz] = Raster.sectionOf(key);
    for (let cell = 0; cell < Raster.cells; cell++) {
      const id = blocks[cell];
      if (id === Block.none || id === Block.air) continue;
      const x = sx * 16 + (cell & 15), y = sy * 16 + (cell >> 8), z = sz * 16 + ((cell >> 4) & 15);
      if (min === undefined) {
        min = [x, y, z];
        max = [x, y, z];
      }
      min = [Math.min(min[0], x), Math.min(min[1], y), Math.min(min[2], z)];
      max = [Math.max(max[0], x), Math.max(max[1], y), Math.max(max[2], z)];
    }
  }
  return min === undefined ? undefined : { min: { x: min[0], y: min[1], z: min[2] }, max: { x: max[0], y: max[1], z: max[2] } };
};

/** A box of blocks: interned states and the preview's facts of each, with light. */
export interface Volume {
  /** Section coordinates of the box's first section, and its size in sections. */
  readonly origin: readonly [number, number, number];
  readonly size: readonly [number, number, number];
  /** Interned states, x fastest, then z, then y; air where nothing is. */
  readonly states: Uint16Array;
  readonly light: Uint8Array;
  readonly info: (id: number) => Facts.Info;
  readonly at: (x: number, y: number, z: number) => number;
}

const blocksLight = (info: Facts.Info) => info.facts.solidRender || /_(slab|stairs)\}/.test(info.client);

/** The composed sections in a box one section wider on every side, lit. */
export const volume = (sections: ReadonlyMap<number, Uint16Array>, table: Facts.Table): Volume | undefined => {
  const span = bounds(sections);
  if (span === undefined) return undefined;
  const origin = [(span.min.x >> 4) - 1, (span.min.y >> 4) - 1, (span.min.z >> 4) - 1] as const;
  const size = [(span.max.x >> 4) - origin[0] + 2, (span.max.y >> 4) - origin[1] + 2, (span.max.z >> 4) - origin[2] + 2] as const;
  const width = size[0] * 16, height = size[1] * 16, depth = size[2] * 16;
  const states = new Uint16Array(width * height * depth).fill(Block.air);
  const index = (x: number, y: number, z: number) => (y * depth + z) * width + x;
  for (const [key, blocks] of sections) {
    const [sx, sy, sz] = Raster.sectionOf(key);
    const bx = (sx - origin[0]) * 16, by = (sy - origin[1]) * 16, bz = (sz - origin[2]) * 16;
    for (let cell = 0; cell < Raster.cells; cell++) {
      const id = blocks[cell];
      if (id !== Block.none) states[index(bx + (cell & 15), by + (cell >> 8), bz + ((cell >> 4) & 15))] = id;
    }
  }
  const infos: Array<Facts.Info | undefined> = [];
  const info = (id: number): Facts.Info => {
    const known = infos[id];
    if (known !== undefined) return known;
    const found = table.info(Block.keyOf(id));
    infos[id] = found;
    return found;
  };

  // Light: sky in the high four bits, block in the low four, spread breadth first.
  const sky = new Uint8Array(states.length);
  const glow = new Uint8Array(states.length);
  const opaque = new Uint8Array(states.length);
  for (let at = 0; at < states.length; at++) opaque[at] = blocksLight(info(states[at])) ? 1 : 0;
  const spread = (levels: Uint8Array, queue: Array<number>) => {
    for (let head = 0; head < queue.length; head++) {
      const at = queue[head];
      const level = levels[at];
      if (level <= 1) continue;
      const x = at % width, z = Math.floor(at / width) % depth, y = Math.floor(at / (width * depth));
      const visit = (nx: number, ny: number, nz: number) => {
        if (nx < 0 || ny < 0 || nz < 0 || nx >= width || ny >= height || nz >= depth) return;
        const next = index(nx, ny, nz);
        if (opaque[next] === 1 || levels[next] >= level - 1) return;
        levels[next] = level - 1;
        queue.push(next);
      };
      visit(x - 1, y, z);
      visit(x + 1, y, z);
      visit(x, y - 1, z);
      visit(x, y + 1, z);
      visit(x, y, z - 1);
      visit(x, y, z + 1);
    }
  };
  const skyQueue: Array<number> = [];
  for (let z = 0; z < depth; z++) {
    for (let x = 0; x < width; x++) {
      for (let y = height - 1; y >= 0; y--) {
        const at = index(x, y, z);
        if (opaque[at] === 1) break;
        sky[at] = 15;
        skyQueue.push(at);
      }
    }
  }
  spread(sky, skyQueue);
  const glowQueue: Array<number> = [];
  for (let at = 0; at < states.length; at++) {
    const level = info(states[at]).facts.lightEmission;
    if (level > 0) {
      glow[at] = level;
      glowQueue.push(at);
    }
  }
  spread(glow, glowQueue);
  const light = new Uint8Array(states.length);
  for (let at = 0; at < states.length; at++) light[at] = (sky[at] << 4) | glow[at];

  return {
    origin,
    size,
    states,
    light,
    info,
    at: (x, y, z) => {
      const lx = x - origin[0] * 16, ly = y - origin[1] * 16, lz = z - origin[2] * 16;
      return lx < 0 || ly < 0 || lz < 0 || lx >= width || ly >= height || lz >= depth ? Block.air : states[index(lx, ly, lz)];
    },
  };
};

const encodeFrame = Schema.encodeEffect(ViewWorld.FrameJson);

/** The world stream of `volume`, one JSON frame per line. */
export const stream = (volume: Volume): Effect.Effect<string, Schema.SchemaError> => {
  const [ox, oy, oz] = volume.origin;
  const [sx, sy, sz] = volume.size;
  const numbers = new Map<number, number>([[Block.air, 0]]);
  const facts: Array<ViewWorld.StateFacts> = [volume.info(Block.air).facts];
  const number = (id: number) => {
    let known = numbers.get(id);
    if (known === undefined) {
      known = facts.length;
      numbers.set(id, known);
      facts.push(volume.info(id).facts);
    }
    return known;
  };
  const width = sx * 16, depth = sz * 16;
  const sectionFrames: Array<ViewWorld.Frame> = [];
  const neighbors = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]] as const;
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const blocks = new Uint8Array(4096 * 2);
        const faces = new Uint8Array(4096);
        const light = new Uint8Array(4096);
        const tints: Array<Array<number>> = [];
        for (let cell = 0; cell < 4096; cell++) {
          const lx = x * 16 + (cell & 15), ly = y * 16 + (cell >> 8), lz = z * 16 + ((cell >> 4) & 15);
          const at = (ly * depth + lz) * width + lx;
          const id = volume.states[at];
          const state = number(id);
          blocks[cell * 2] = state & 0xff;
          blocks[cell * 2 + 1] = state >> 8;
          light[cell] = volume.light[at];
          if (id === Block.air) continue;
          const here = volume.info(id);
          let mask = 0;
          for (let face = 0; face < 6; face++) {
            const [dx, dy, dz] = neighbors[face];
            const other = volume.at(ox * 16 + lx + dx, oy * 16 + ly + dy, oz * 16 + lz + dz);
            const there = volume.info(other);
            const hidden = there.facts.solidRender || (other === id && !here.facts.solidRender && here.facts.fullBlock);
            if (!hidden) mask |= 1 << face;
          }
          faces[cell] = mask;
          if (here.tints.length > 0) tints.push([cell, ...here.tints]);
        }
        sectionFrames.push({
          _tag: "Section",
          x: ox + x,
          y: oy + y,
          z: oz + z,
          blocks: ViewWorld.compact(blocks, 2),
          faces: ViewWorld.compact(faces),
          light: ViewWorld.compact(light),
          tints,
          offsets: [],
        });
      }
    }
  }
  const frames: ReadonlyArray<ViewWorld.Frame> = [
    { _tag: "Hello", version: "26.3", dimension: "minecraft:overworld", minY: -64, height: 384 },
    { _tag: "States", states: facts },
    ...sectionFrames,
  ];
  return Effect.map(Effect.forEach(frames, (frame) => encodeFrame(frame), { concurrency: 1 }), (lines) => Array.join(lines, "\n") + "\n");
};
