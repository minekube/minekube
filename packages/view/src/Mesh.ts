import { Array } from "effect";
import { dual } from "effect/Function";
import * as Atlas from "./Atlas.ts";
import type * as Fluid from "./Fluid.ts";
import type * as Lighter from "./Lighter.ts";
import type * as Model from "./Model.ts";
import * as Sprite from "./Sprite.ts";

/**
 * Vertex data for baked quads, one buffer per section layer, ready for the GPU. A vertex is 28 bytes,
 * the client's own `BLOCK` format: position (3 x f32), atlas UV (2 x f32), color (4 x u8: shade
 * times tint, as `ModelBlockRenderer` works it out), light (2 x u16: block and sky, 0 to 240).
 */

export const stride = 28;

/** The two triangles of quad `quad` (its corners 0 1 2 and 0 2 3), written at `at`. */
const writeQuad = (indices: Uint32Array, at: number, quad: number) => {
  const first = quad * 4;
  indices[at] = first;
  indices[at + 1] = first + 1;
  indices[at + 2] = first + 2;
  indices[at + 3] = first;
  indices[at + 4] = first + 2;
  indices[at + 5] = first + 3;
};

export interface Mesh {
  readonly vertices: ArrayBuffer;
  /** Two triangles per quad. */
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly quads: number;
}

export type Layers = Readonly<Record<Sprite.Layer, Mesh>>;

/**
 * A block's quads at a position (with its model offset). `tint` gives the color of a tint index as
 * the client computes it (0xAARRGGBB, or -1 for none); `lit` the shade and light of a quad's
 * corners (`Lighter`).
 */
export interface Placed {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly quads: ReadonlyArray<Model.Quad>;
  readonly tint: (index: number) => number;
  readonly lit: (quad: Model.Quad) => Lighter.Lit;
}

const channel = (color: number, shift: number) => (color >>> shift) & 0xff;

/** `ARGB.multiply`: channel by channel, rounded down; -1 leaves the other color as it is. */
const multiply = (a: number, b: number) => {
  if (a === -1 || a === 0xffffffff) return b;
  if (b === -1 || b === 0xffffffff) return a;
  let out = 0;
  for (const shift of [24, 16, 8, 0]) out |= Math.floor((channel(a, shift) * channel(b, shift)) / 255) << shift;
  return out >>> 0;
};

/** `LightCoordsUtil.lightCoordsWithEmission` for packed light. */
const withEmission = (light: number, emission: number) => {
  if (emission === 0) return light;
  const sky = Math.max((light >> 20) & 0xf, emission), block = Math.max((light >> 4) & 0xf, emission);
  return (block << 4) | (sky << 20);
};

class Builder {
  private vertices = new ArrayBuffer(stride * 4 * 1024);
  private floats = new Float32Array(this.vertices);
  private bytes = new Uint8Array(this.vertices);
  private words = new Uint16Array(this.vertices);
  quads = 0;

  private grow() {
    if ((this.quads + 1) * 4 * stride <= this.vertices.byteLength) return;
    const grown = new ArrayBuffer(this.vertices.byteLength * 2);
    new Uint8Array(grown).set(this.bytes);
    this.vertices = grown;
    this.floats = new Float32Array(grown);
    this.bytes = new Uint8Array(grown);
    this.words = new Uint16Array(grown);
  }

  private vertex(vertex: number, x: number, y: number, z: number, u: number, v: number, color: number, light: number) {
    const at = (this.quads * 4 + vertex) * stride;
    this.floats[at / 4] = x;
    this.floats[at / 4 + 1] = y;
    this.floats[at / 4 + 2] = z;
    this.floats[at / 4 + 3] = u;
    this.floats[at / 4 + 4] = v;
    this.bytes[at + 20] = channel(color, 16);
    this.bytes[at + 21] = channel(color, 8);
    this.bytes[at + 22] = channel(color, 0);
    this.bytes[at + 23] = channel(color, 24);
    // `smoothBlock` and `smoothSky` of the packed light: level times 16.
    this.words[at / 2 + 12] = light & 0xff;
    this.words[at / 2 + 13] = (light >> 16) & 0xff;
  }

  add(placed: Placed, quad: Model.Quad, atlas: Atlas.Layout) {
    this.grow();
    // The tint multiplied after the shade, as in `putQuadWithTint`.
    const tint = quad.tintIndex < 0 ? -1 : placed.tint(quad.tintIndex);
    const lit = placed.lit(quad);
    for (let vertex = 0; vertex < 4; vertex++) {
      const [u, v] = Atlas.uv(atlas, quad.material.sprite, quad.uvs[vertex * 2], quad.uvs[vertex * 2 + 1]);
      this.vertex(
        vertex,
        placed.x + quad.positions[vertex * 3], placed.y + quad.positions[vertex * 3 + 1], placed.z + quad.positions[vertex * 3 + 2],
        u, v,
        multiply(lit.colors[vertex], tint),
        withEmission(lit.lights[vertex], quad.lightEmission),
      );
    }
    this.quads++;
  }

  /** A fluid face: its corners as the client writes them. */
  addFluid(quad: Fluid.Quad, atlas: Atlas.Layout) {
    this.grow();
    for (let vertex = 0; vertex < 4; vertex++) {
      const [u, v] = Atlas.uv(atlas, quad.sprite, quad.uvs[vertex * 2], quad.uvs[vertex * 2 + 1]);
      this.vertex(vertex, quad.positions[vertex * 3], quad.positions[vertex * 3 + 1], quad.positions[vertex * 3 + 2], u, v, quad.color, quad.light);
    }
    this.quads++;
  }

  build(): Mesh {
    const indices = new Uint32Array(this.quads * 6);
    for (let quad = 0; quad < this.quads; quad++) writeQuad(indices, quad * 6, quad);
    return { vertices: this.vertices.slice(0, this.quads * 4 * stride), indices, quads: this.quads };
  }
}

/**
 * The order to draw a translucent mesh's quads in, as `MeshData.sortQuads` with
 * `VertexSorting.byDistance` sorts them for the client's camera at `eye` (relative to the mesh's
 * origin): each quad by the middle of its first and third corner, the farthest first, quads equally
 * far in the order they were written.
 */
export const sorted: {
  (eye: readonly [number, number, number]): (mesh: Mesh) => Uint32Array;
  (mesh: Mesh, eye: readonly [number, number, number]): Uint32Array;
} = dual(2, (mesh: Mesh, eye: readonly [number, number, number]): Uint32Array => {
  const f = Math.fround;
  const floats = new Float32Array(mesh.vertices);
  const ex = f(eye[0]), ey = f(eye[1]), ez = f(eye[2]);
  const keys = new Float32Array(mesh.quads);
  for (let quad = 0; quad < mesh.quads; quad++) {
    const first = (quad * 4 * stride) / 4, third = ((quad * 4 + 2) * stride) / 4;
    const dx = f(f(f(floats[first] + floats[third]) / 2) - ex);
    const dy = f(f(f(floats[first + 1] + floats[third + 1]) / 2) - ey);
    const dz = f(f(f(floats[first + 2] + floats[third + 2]) / 2) - ez);
    keys[quad] = f(f(f(dx * dx) + f(dy * dy)) + f(dz * dz));
  }
  // `Array.prototype.sort` is stable, as the client's merge sort.
  const order: Array<number> = [];
  for (let quad = 0; quad < mesh.quads; quad++) order.push(quad);
  order.sort((a, b) => keys[b] - keys[a]);
  const indices = new Uint32Array(mesh.quads * 6);
  for (let at = 0; at < order.length; at++) writeQuad(indices, at * 6, order[at]);
  return indices;
});

/** Sorts every quad of `placed` and every fluid face into its section layer and writes its vertices. */
export const build: {
  (placed: Iterable<Placed>, fluids?: Iterable<Fluid.Quad>): (atlas: Atlas.Layout) => Layers;
  (atlas: Atlas.Layout, placed: Iterable<Placed>, fluids?: Iterable<Fluid.Quad>): Layers;
} = dual((args) => typeof args[0] === "object" && args[0] !== null && "regions" in args[0], (atlas: Atlas.Layout, placed: Iterable<Placed>, fluids: Iterable<Fluid.Quad> = []): Layers => {
  const layers = { SOLID: new Builder(), CUTOUT: new Builder(), TRANSLUCENT: new Builder() };
  for (const quad of fluids) layers[quad.layer].addFluid(quad, atlas);
  for (const block of placed) {
    for (const quad of block.quads) {
      const sprite = atlas.sprites.get(quad.material.sprite) ?? Atlas.missing;
      layers[Sprite.layer(sprite, quad.uvRect, quad.material.forceTranslucent)].add(block, quad, atlas);
    }
  }
  return { SOLID: layers.SOLID.build(), CUTOUT: layers.CUTOUT.build(), TRANSLUCENT: layers.TRANSLUCENT.build() };
});
