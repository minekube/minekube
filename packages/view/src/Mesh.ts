import * as Atlas from "./Atlas.ts";
import type * as Model from "./Model.ts";
import * as Sprite from "./Sprite.ts";

/**
 * Vertex data for baked quads, one buffer per section layer, ready for the GPU. A vertex is 24 bytes:
 * position (3 x f32), atlas UV (2 x f32), color (4 x u8: tint times shade, as `ModelBlockRenderer`).
 */

export const stride = 24;

export interface Mesh {
  readonly vertices: ArrayBuffer;
  /** Two triangles per quad. */
  readonly indices: Uint32Array;
  readonly quads: number;
}

export type Layers = Readonly<Record<Sprite.Layer, Mesh>>;

/** The brightness of a face by the direction it shades as, in the overworld (`ClientLevel.getShade`). */
const shades: Record<Model.Direction, number> = { down: 0.5, up: 1, north: 0.8, south: 0.8, west: 0.6, east: 0.6 };

/** A block's quads at a position, with the color of each tint index (0xRRGGBB). */
export interface Placed {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly quads: ReadonlyArray<Model.Quad>;
  readonly tint: (index: number) => number;
}

class Builder {
  private vertices = new ArrayBuffer(stride * 4 * 1024);
  private floats = new Float32Array(this.vertices);
  private bytes = new Uint8Array(this.vertices);
  quads = 0;

  add(placed: Placed, quad: Model.Quad, atlas: Atlas.Atlas) {
    if ((this.quads + 1) * 4 * stride > this.vertices.byteLength) {
      const grown = new ArrayBuffer(this.vertices.byteLength * 2);
      new Uint8Array(grown).set(this.bytes);
      this.vertices = grown;
      this.floats = new Float32Array(grown);
      this.bytes = new Uint8Array(grown);
    }
    const tint = quad.tintIndex < 0 ? 0xffffff : placed.tint(quad.tintIndex);
    const shade = shades[quad.shade];
    const r = Math.round(((tint >> 16) & 0xff) * shade), g = Math.round(((tint >> 8) & 0xff) * shade), b = Math.round((tint & 0xff) * shade);
    for (let vertex = 0; vertex < 4; vertex++) {
      const at = (this.quads * 4 + vertex) * stride;
      const [u, v] = Atlas.uv(atlas, quad.material.sprite, quad.uvs[vertex * 2]!, quad.uvs[vertex * 2 + 1]!);
      this.floats[at / 4] = placed.x + quad.positions[vertex * 3]!;
      this.floats[at / 4 + 1] = placed.y + quad.positions[vertex * 3 + 1]!;
      this.floats[at / 4 + 2] = placed.z + quad.positions[vertex * 3 + 2]!;
      this.floats[at / 4 + 3] = u;
      this.floats[at / 4 + 4] = v;
      this.bytes[at + 20] = r;
      this.bytes[at + 21] = g;
      this.bytes[at + 22] = b;
      this.bytes[at + 23] = 255;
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
