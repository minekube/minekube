import type { Shades } from "./Environment.ts";
import type * as Model from "./Model.ts";

/**
 * Light and shade at each corner of a quad, ported from the client's `BlockModelLighter` and
 * `LightCoordsUtil`: smooth lighting with ambient occlusion from the blocks around a face, or flat
 * light from the block in front of it. Single-precision arithmetic, as in the client. What a block
 * state is for lighting (`Facts`) and the light in the world come from the client's world stream.
 */

/** What lighting asks of a block state (`World.StateFacts`). */
export interface Facts {
  readonly lightEmission: number;
  readonly emissiveRendering: boolean;
  readonly solidRender: boolean;
  readonly lightPermeable: boolean;
  readonly shadeBrightness: number;
  /** `isCollisionShapeFullBlock`. */
  readonly fullBlock: boolean;
}

/** The blocks around the one being lit. */
export interface Level {
  readonly facts: (x: number, y: number, z: number) => Facts;
  /** Block and sky light at a position, packed as `LightCoordsUtil.pack` does: `block << 4 | sky << 20`. */
  readonly brightness: (x: number, y: number, z: number) => number;
}

/** Each corner's color before the tint (0xAARRGGBB) and light (packed, 0 to 240 per level). */
export interface Lit {
  readonly colors: readonly [number, number, number, number];
  readonly lights: readonly [number, number, number, number];
}

type Direction = Model.Direction;

const f = Math.fround;

const step: Readonly<Record<Direction, readonly [number, number, number]>> = {
  down: [0, -1, 0],
  up: [0, 1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  west: [-1, 0, 0],
  east: [1, 0, 0],
};

// `SizeInfo`: indices into the face shape.
const DOWN = 0, UP = 1, NORTH = 2, SOUTH = 3, WEST = 4, EAST = 5;
const FLIP_DOWN = 6, FLIP_UP = 7, FLIP_NORTH = 8, FLIP_SOUTH = 9, FLIP_WEST = 10, FLIP_EAST = 11;

/**
 * `AdjacencyInfo`: the four blocks along a face's edges, and for faces that do not fill the block,
 * how each corner weighs the four corner values (pairs of face shape entries multiplied). Taken
 * from the client's table; every direction weighs non-cubic faces.
 */
const adjacency: Readonly<Record<Direction, { readonly corners: readonly [Direction, Direction, Direction, Direction]; readonly weights: ReadonlyArray<ReadonlyArray<number>> }>> = {
  down: { corners: ["west", "east", "north", "south"], weights: [[10, 3, 10, 9, 4, 9, 4, 3], [10, 2, 10, 8, 4, 8, 4, 2], [11, 2, 11, 8, 5, 8, 5, 2], [11, 3, 11, 9, 5, 9, 5, 3]] },
  up: { corners: ["east", "west", "north", "south"], weights: [[5, 3, 5, 9, 11, 9, 11, 3], [5, 2, 5, 8, 11, 8, 11, 2], [4, 2, 4, 8, 10, 8, 10, 2], [4, 3, 4, 9, 10, 9, 10, 3]] },
  north: { corners: ["up", "down", "east", "west"], weights: [[1, 10, 1, 4, 7, 4, 7, 10], [1, 11, 1, 5, 7, 5, 7, 11], [0, 11, 0, 5, 6, 5, 6, 11], [0, 10, 0, 4, 6, 4, 6, 10]] },
  south: { corners: ["west", "east", "down", "up"], weights: [[1, 10, 7, 10, 7, 4, 1, 4], [0, 10, 6, 10, 6, 4, 0, 4], [0, 11, 6, 11, 6, 5, 0, 5], [1, 11, 7, 11, 7, 5, 1, 5]] },
  west: { corners: ["up", "down", "north", "south"], weights: [[1, 3, 1, 9, 7, 9, 7, 3], [1, 2, 1, 8, 7, 8, 7, 2], [0, 2, 0, 8, 6, 8, 6, 2], [0, 3, 0, 9, 6, 9, 6, 3]] },
  east: { corners: ["down", "up", "north", "south"], weights: [[6, 3, 6, 9, 0, 9, 0, 3], [6, 2, 6, 8, 0, 8, 0, 2], [7, 2, 7, 8, 1, 8, 1, 2], [7, 3, 7, 9, 1, 9, 1, 3]] },
};

/** `AmbientVertexRemap`: which quad corner each of the four computed corners lands on. */
const remap: Readonly<Record<Direction, readonly [number, number, number, number]>> = {
  down: [0, 1, 2, 3],
  up: [2, 3, 0, 1],
  north: [3, 0, 1, 2],
  south: [0, 1, 2, 3],
  west: [3, 0, 1, 2],
  east: [1, 2, 3, 0],
};

const sky = (packed: number) => (packed >> 20) & 0xf;
const block = (packed: number) => (packed >> 4) & 0xf;

/** `LightCoordsUtil.getLightCoords`: the light a block state at a position gives off or receives. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- several times per lit quad in the mesher, where dual's dispatch is not wanted
export const lightCoords = (level: Level, facts: Facts, x: number, y: number, z: number): number => {
  if (facts.emissiveRendering) return 0xf000f0;
  const packed = level.brightness(x, y, z);
  return block(packed) < facts.lightEmission ? (packed & 0xff0000) | (facts.lightEmission << 4) : packed;
};

/** `LightCoordsUtil.smoothBlend`. */
const smoothBlend = (a: number, b: number, c: number, center: number) => {
  if (sky(center) > 2 || block(center) > 2) {
    if (a === 0) a = center;
    else if (sky(a) === 0) a |= center & 0xff0000;
    if (b === 0) b = center;
    else if (sky(b) === 0) b |= center & 0xff0000;
    if (c === 0) c = center;
    else if (sky(c) === 0) c |= center & 0xff0000;
  }
  return ((a + b + c + center) >> 2) & 0xff00ff;
};

/** `LightCoordsUtil.smoothWeightedBlend`. */
const smoothWeightedBlend = (coords: readonly [number, number, number, number], weights: readonly [number, number, number, number]) => {
  const part = (shift: number) =>
    Math.trunc(f(f(f(f(((coords[0] >> shift) & 0xff) * weights[0]) + f(((coords[1] >> shift) & 0xff) * weights[1])) + f(((coords[2] >> shift) & 0xff) * weights[2])) + f(((coords[3] >> shift) & 0xff) * weights[3])));
  return (part(0) & 0xff) | ((part(16) & 0xff) << 16);
};

/** `ARGB.gray`. */
const gray = (brightness: number) => {
  const value = Math.floor(f(f(brightness) * 255));
  return (0xff000000 | (value << 16) | (value << 8) | value) >>> 0;
};

/** `ARGB.scaleRGB` with one factor. */
const scale = (color: number, factor: number) => {
  const channel = (shift: number) => Math.min(255, Math.max(0, Math.trunc(f(((color >>> shift) & 0xff) * f(factor)))));
  return ((color & 0xff000000) | (channel(16) << 16) | (channel(8) << 8) | channel(0)) >>> 0;
};

interface Shape {
  /** The quad lies in the plane of the block's face, or the block fills its collision box. */
  readonly cubic: boolean;
  /** The quad does not cover its whole face. */
  readonly partial: boolean;
  /** `faceShape`, by `SizeInfo`. */
  readonly sizes: ReadonlyArray<number>;
}

/** `prepareQuadShape`. */
const shape = (facts: Facts, quad: Model.Quad): Shape => {
  let minX = 32, minY = 32, minZ = 32, maxX = -32, maxY = -32, maxZ = -32;
  for (let vertex = 0; vertex < 4; vertex++) {
    const x = quad.positions[vertex * 3], y = quad.positions[vertex * 3 + 1], z = quad.positions[vertex * 3 + 2];
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  const sizes = [];
  sizes[WEST] = minX;
  sizes[EAST] = maxX;
  sizes[DOWN] = minY;
  sizes[UP] = maxY;
  sizes[NORTH] = minZ;
  sizes[SOUTH] = maxZ;
  sizes[FLIP_WEST] = f(1 - minX);
  sizes[FLIP_EAST] = f(1 - maxX);
  sizes[FLIP_DOWN] = f(1 - minY);
  sizes[FLIP_UP] = f(1 - maxY);
  sizes[FLIP_NORTH] = f(1 - minZ);
  sizes[FLIP_SOUTH] = f(1 - maxZ);
  const low = f(1.0e-4), high = f(0.9999);
  const partial = {
    down: minX >= low || minZ >= low || maxX <= high || maxZ <= high,
    up: minX >= low || minZ >= low || maxX <= high || maxZ <= high,
    north: minX >= low || minY >= low || maxX <= high || maxY <= high,
    south: minX >= low || minY >= low || maxX <= high || maxY <= high,
    west: minY >= low || minZ >= low || maxY <= high || maxZ <= high,
    east: minY >= low || minZ >= low || maxY <= high || maxZ <= high,
  }[quad.direction];
  const cubic = {
    down: minY === maxY && (minY < low || facts.fullBlock),
    up: minY === maxY && (maxY > high || facts.fullBlock),
    north: minZ === maxZ && (minZ < low || facts.fullBlock),
    south: minZ === maxZ && (maxZ > high || facts.fullBlock),
    west: minX === maxX && (minX < low || facts.fullBlock),
    east: minX === maxX && (maxX > high || facts.fullBlock),
  }[quad.direction];
  return { cubic, partial, sizes };
};

/** A quad with the same `light` at every corner, shaded by the direction it faces, as flat light does. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- once per quad in the mesher, where dual's dispatch is not wanted
export const plain = (quad: Model.Quad, shades: Shades, light: number): Lit => {
  const color = gray(shades[quad.shade]);
  return { colors: [color, color, color, color], lights: [light, light, light, light] };
};

/**
 * `prepareQuadFlat`: one light for the whole quad, `light` when the caller already knows it (a
 * face toward a neighbor: the block's own state at the neighbor's position), otherwise from the
 * block, or from in front of it when the quad lies on the block's face.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- once per quad in the mesher; with eight arguments dual would apply `arguments` on every call
export const flat = (level: Level, facts: Facts, x: number, y: number, z: number, quad: Model.Quad, shades: Shades, light?: number): Lit => {
  if (light !== undefined) return plain(quad, shades, light);
  const [dx, dy, dz] = shape(facts, quad).cubic ? step[quad.direction] : [0, 0, 0];
  return plain(quad, shades, lightCoords(level, facts, x + dx, y + dy, z + dz));
};

/** `prepareQuadAmbientOcclusion`: light and shade blended per corner from the blocks around the face. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- once per quad in the mesher; with seven arguments dual would apply `arguments` on every call
export const smooth = (level: Level, facts: Facts, x: number, y: number, z: number, quad: Model.Quad, shades: Shades): Lit => {
  const { cubic, partial, sizes } = shape(facts, quad);
  const direction = quad.direction;
  const [dx, dy, dz] = step[direction];
  const bx = cubic ? x + dx : x, by = cubic ? y + dy : y, bz = cubic ? z + dz : z;
  const info = adjacency[direction];
  const at = (...offsets: ReadonlyArray<Direction>) => {
    let px = bx, py = by, pz = bz;
    for (const offset of offsets) {
      px += step[offset][0];
      py += step[offset][1];
      pz += step[offset][2];
    }
    return [px, py, pz] as const;
  };
  const sample = (...offsets: ReadonlyArray<Direction>) => {
    const [px, py, pz] = at(...offsets);
    const state = level.facts(px, py, pz);
    return { light: lightCoords(level, state, px, py, pz), shade: state.shadeBrightness };
  };
  const [c0, c1, c2, c3] = info.corners;
  const s0 = sample(c0), s1 = sample(c1), s2 = sample(c2), s3 = sample(c3);
  const permeable = (corner: Direction) => {
    const [px, py, pz] = at(corner, direction);
    return level.facts(px, py, pz).lightPermeable;
  };
  const p0 = permeable(c0), p1 = permeable(c1), p2 = permeable(c2), p3 = permeable(c3);
  const s02 = p2 || p0 ? sample(c0, c2) : s0;
  const s03 = p3 || p0 ? sample(c0, c3) : s0;
  const s12 = p2 || p1 ? sample(c1, c2) : s0;
  const s13 = p3 || p1 ? sample(c1, c3) : s0;

  let lightCenter = lightCoords(level, facts, x, y, z);
  const next = level.facts(x + dx, y + dy, z + dz);
  if (cubic || !next.solidRender) lightCenter = lightCoords(level, next, x + dx, y + dy, z + dz);
  const shadeCenter = cubic ? level.facts(bx, by, bz).shadeBrightness : facts.shadeBrightness;

  const quarter = (a: number, b: number, c: number, d: number) => f(f(f(f(f(a) + f(b)) + f(c)) + f(d)) * 0.25);
  const shade1 = quarter(s3.shade, s0.shade, s03.shade, shadeCenter);
  const shade2 = quarter(s2.shade, s0.shade, s02.shade, shadeCenter);
  const shade3 = quarter(s2.shade, s1.shade, s12.shade, shadeCenter);
  const shade4 = quarter(s3.shade, s1.shade, s13.shade, shadeCenter);
  const light1 = smoothBlend(s3.light, s0.light, s03.light, lightCenter);
  const light2 = smoothBlend(s2.light, s0.light, s02.light, lightCenter);
  const light3 = smoothBlend(s2.light, s1.light, s12.light, lightCenter);
  const light4 = smoothBlend(s3.light, s1.light, s13.light, lightCenter);

  const colors: [number, number, number, number] = [0, 0, 0, 0];
  const lights: [number, number, number, number] = [0, 0, 0, 0];
  const order = remap[direction];
  if (!partial) {
    colors[order[0]] = gray(shade1);
    colors[order[1]] = gray(shade2);
    colors[order[2]] = gray(shade3);
    colors[order[3]] = gray(shade4);
    lights[order[0]] = light1;
    lights[order[1]] = light2;
    lights[order[2]] = light3;
    lights[order[3]] = light4;
  } else {
    for (let corner = 0; corner < 4; corner++) {
      const pairs = info.weights[corner];
      const weight = (index: number) => f(sizes[pairs[index]] * sizes[pairs[index + 1]]);
      const weights = [weight(0), weight(2), weight(4), weight(6)] as const;
      const blended = f(f(f(f(shade1 * weights[0]) + f(shade2 * weights[1])) + f(shade3 * weights[2])) + f(shade4 * weights[3]));
      colors[order[corner]] = gray(Math.min(1, Math.max(0, blended)));
      lights[order[corner]] = smoothWeightedBlend([light1, light2, light3, light4], weights);
    }
  }
  const brightness = shades[quad.shade];
  return {
    colors: [scale(colors[0], brightness), scale(colors[1], brightness), scale(colors[2], brightness), scale(colors[3], brightness)],
    lights,
  };
};
