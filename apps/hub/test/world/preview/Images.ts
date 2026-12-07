import * as Block from "../../../src/world/Block.ts";
import type * as Stream from "./Stream.ts";

// Cheap pictures of a composed world, drawn in Bun without a browser: the world from above, and from the south-east
// at an isometric angle. Each block is its texture's average color, its faces shaded as the game shades them, darker
// where less light reaches.

export interface Image {
  readonly width: number;
  readonly height: number;
  /** 0xAARRGGBB, row by row. */
  readonly pixels: Uint32Array;
}

const shade = (color: number, factor: number) =>
  (0xff000000 |
    (Math.min(255, Math.round(((color >>> 16) & 0xff) * factor)) << 16) |
    (Math.min(255, Math.round(((color >>> 8) & 0xff) * factor)) << 8) |
    Math.min(255, Math.round((color & 0xff) * factor))) >>> 0;

/** How bright a face is with `light` (sky << 4 | block) in front of it. */
const brightness = (light: number) => 0.3 + 0.7 * (Math.max(light >> 4, light & 15) / 15);

const box = (volume: Stream.Volume) => {
  const [ox, oy, oz] = volume.origin;
  const [sx, sy, sz] = volume.size;
  return { x0: ox * 16, y0: oy * 16, z0: oz * 16, x1: (ox + sx) * 16, y1: (oy + sy) * 16, z1: (oz + sz) * 16 };
};

const lightAt = (volume: Stream.Volume, x: number, y: number, z: number) => {
  const [ox, oy, oz] = volume.origin;
  const width = volume.size[0] * 16, height = volume.size[1] * 16, depth = volume.size[2] * 16;
  const lx = x - ox * 16, ly = y - oy * 16, lz = z - oz * 16;
  if (lx < 0 || ly < 0 || lz < 0 || lx >= width || ly >= height || lz >= depth) return 0xf0;
  return volume.light[(ly * depth + lz) * width + lx];
};

/** The world from above, `scale` pixels a block, north up. */
export const topDown = (volume: Stream.Volume, scale = 4): Image => {
  const { x0, y0, z0, x1, y1, z1 } = box(volume);
  const width = (x1 - x0) * scale, height = (z1 - z0) * scale;
  const pixels = new Uint32Array(width * height);
  const heights = new Int32Array((x1 - x0) * (z1 - z0)).fill(y0 - 1);
  for (let z = z0; z < z1; z++) {
    for (let x = x0; x < x1; x++) {
      for (let y = y1 - 1; y >= y0; y--) {
        const id = volume.at(x, y, z);
        if (id === Block.air || !volume.info(id).visible) continue;
        heights[(z - z0) * (x1 - x0) + (x - x0)] = y;
        break;
      }
    }
  }
  for (let z = z0; z < z1; z++) {
    for (let x = x0; x < x1; x++) {
      const y = heights[(z - z0) * (x1 - x0) + (x - x0)];
      if (y < y0) continue;
      const info = volume.info(volume.at(x, y, z));
      const north = z > z0 ? heights[(z - 1 - z0) * (x1 - x0) + (x - x0)] : y;
      const west = x > x0 ? heights[(z - z0) * (x1 - x0) + (x - 1 - x0)] : y;
      // Lit from the north-west, as maps are: a step up from there is brighter, a step down darker.
      const relief = 1 + Math.max(-0.25, Math.min(0.25, ((y - north) + (y - west)) * 0.06));
      const color = shade(info.top, relief * brightness(lightAt(volume, x, y + 1, z)));
      for (let dz = 0; dz < scale; dz++) for (let dx = 0; dx < scale; dx++) pixels[((z - z0) * scale + dz) * width + (x - x0) * scale + dx] = color;
    }
  }
  return { width, height, pixels };
};

/** The world from the south-east and above, isometric, `scale` pixels a block along each axis. */
export const isometric = (volume: Stream.Volume, scale = 4): Image => {
  const { x0, y0, z0, x1, y1, z1 } = box(volume);
  const nx = x1 - x0, ny = y1 - y0, nz = z1 - z0;
  // A point (x, y, z) lands at ((x - z) * s, (x + z) * s / 2 - y * s), shifted onto the canvas.
  const width = (nx + nz) * scale + 2;
  const height = Math.ceil(((nx + nz) * scale) / 2 + ny * scale) + 2;
  const pixels = new Uint32Array(width * height);
  const project = (x: number, y: number, z: number): readonly [number, number] =>
    [(x - x0 - (z - z0) + nz) * scale, ((x - x0 + (z - z0)) * scale) / 2 + (y1 - y) * scale];
  const solid = (x: number, y: number, z: number) => {
    const id = volume.at(x, y, z);
    return id !== Block.air && volume.info(id).facts.solidRender;
  };
  /** Fills the convex quad with corners `points` in order. */
  const quad = (points: ReadonlyArray<readonly [number, number]>, color: number) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [px, py] of points) {
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
    for (let py = Math.floor(minY); py <= Math.ceil(maxY); py++) {
      for (let px = Math.floor(minX); px <= Math.ceil(maxX); px++) {
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        let positive = 0, negative = 0;
        for (let i = 0; i < points.length; i++) {
          const [ax, ay] = points[i], [bx, by] = points[(i + 1) % points.length];
          const cross = (bx - ax) * (py + 0.5 - ay) - (by - ay) * (px + 0.5 - ax);
          if (cross > 0) positive++;
          else if (cross < 0) negative++;
        }
        if (positive === 0 || negative === 0) pixels[py * width + px] = color;
      }
    }
  };
  // Far to near: diagonals from the north-west, each from the bottom up.
  for (let sum = 0; sum <= nx + nz - 2; sum++) {
    for (let y = y0; y < y1; y++) {
      for (let x = Math.max(x0, x0 + sum - (nz - 1)); x <= Math.min(x1 - 1, x0 + sum); x++) {
        const z = z0 + sum - (x - x0);
        const id = volume.at(x, y, z);
        if (id === Block.air) continue;
        const info = volume.info(id);
        if (!info.visible) continue;
        if (!solid(x, y + 1, z)) {
          quad([project(x, y + 1, z), project(x + 1, y + 1, z), project(x + 1, y + 1, z + 1), project(x, y + 1, z + 1)], shade(info.top, brightness(lightAt(volume, x, y + 1, z))));
        }
        if (!solid(x, y, z + 1)) {
          quad([project(x, y, z + 1), project(x + 1, y, z + 1), project(x + 1, y + 1, z + 1), project(x, y + 1, z + 1)], shade(info.side, 0.8 * brightness(lightAt(volume, x, y, z + 1))));
        }
        if (!solid(x + 1, y, z)) {
          quad([project(x + 1, y, z), project(x + 1, y, z + 1), project(x + 1, y + 1, z + 1), project(x + 1, y + 1, z)], shade(info.side, 0.6 * brightness(lightAt(volume, x + 1, y, z))));
        }
      }
    }
  }
  return { width, height, pixels };
};
