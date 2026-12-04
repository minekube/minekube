import * as Atlas from "./Atlas.ts";
import type * as Lighter from "./Lighter.ts";
import type * as Model from "./Model.ts";
import * as Sprite from "./Sprite.ts";

/**
 * Vertex data for baked quads, one buffer per section layer, ready for the GPU. A vertex is 28 bytes,
 * the client's own `BLOCK` format: position (3 x f32), atlas UV (2 x f32), color (4 x u8: shade
 * times tint, as `ModelBlockRenderer` works it out), light (2 x u16: block and sky, 0 to 240).
 */

export const stride = 28;

export interface Mesh {
  readonly vertices: ArrayBuffer;
  /** Two triangles per quad. */
  readonly indices: Uint32Array;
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

  add(placed: Placed, quad: Model.Quad, atlas: Atlas.Atlas) {
    if ((this.quads + 1) * 4 * stride > this.vertices.byteLength) {
      const grown = new ArrayBuffer(this.vertices.byteLength * 2);
      new Uint8Array(grown).set(this.bytes);
      this.vertices = grown;
      this.floats = new Float32Array(grown);
      this.bytes = new Uint8Array(grown);
      this.words = new Uint16Array(grown);
    }
    // The tint multiplied after the shade, as in `putQuadWithTint`.
    const tint = quad.tintIndex < 0 ? -1 : placed.tint(quad.tintIndex);
    const lit = placed.lit(quad);
    for (let vertex = 0; vertex < 4; vertex++) {
      const color = multiply(lit.colors[vertex]!, tint);
      const light = withEmission(lit.lights[vertex]!, quad.lightEmission);
      const at = (this.quads * 4 + vertex) * stride;
      const [u, v] = Atlas.uv(atlas, quad.material.sprite, quad.uvs[vertex * 2]!, quad.uvs[vertex * 2 + 1]!);
      this.floats[at / 4] = placed.x + quad.positions[vertex * 3]!;
      this.floats[at / 4 + 1] = placed.y + quad.positions[vertex * 3 + 1]!;
      this.floats[at / 4 + 2] = placed.z + quad.positions[vertex * 3 + 2]!;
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
    this.quads++;
  }

  build(): Mesh {
    const indices = new Uint32Array(this.quads * 6);
    for (let quad = 0; quad < this.quads; quad++) indices.set([0, 1, 2, 0, 2, 3].map((corner) => quad * 4 + corner), quad * 6);
    return { vertices: this.vertices.slice(0, this.quads * 4 * stride), indices, quads: this.quads };
  }
}

/** Sorts every quad of `placed` into its section layer and writes its vertices. */
export const build = (atlas: Atlas.Atlas, placed: Iterable<Placed>): Layers => {
  const layers = { SOLID: new Builder(), CUTOUT: new Builder(), TRANSLUCENT: new Builder() };
  for (const block of placed) {
    for (const quad of block.quads) {
      const sprite = atlas.sprites.get(quad.material.sprite) ?? Atlas.missing;
      layers[Sprite.layer(sprite, quad.uvRect, quad.material.forceTranslucent)].add(block, quad, atlas);
    }
  }
  return { SOLID: layers.SOLID.build(), CUTOUT: layers.CUTOUT.build(), TRANSLUCENT: layers.TRANSLUCENT.build() };
};
