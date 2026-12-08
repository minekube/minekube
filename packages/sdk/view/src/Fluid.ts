import { Array } from "effect";
import type * as Environment from "./Environment.ts";
import type * as Sprite from "./Sprite.ts";
import type * as World from "./World.ts";

/**
 * The faces of a fluid block as `FluidRenderer.tesselate` writes them, from what the client worked
 * out for it (`World.Section.fluids`): the corner heights, which faces show, the flow, tint and light.
 * Positions are within the section; texture coordinates within the sprite (0 to 1), as
 * `TextureAtlasSprite.getU` takes them.
 */

/** Bytes per fluid block in `World.Section.fluids`. */
export const size = 40;

export interface Quad {
  readonly layer: Sprite.Layer;
  readonly sprite: string;
  /** x, y, z of each corner. */
  readonly positions: ReadonlyArray<number>;
  /** u, v of each corner, within the sprite. */
  readonly uvs: ReadonlyArray<number>;
  /** 0xAARRGGBB: the tint times the face's shade. */
  readonly color: number;
  /** Packed light coordinates. */
  readonly light: number;
}

/** A fluid block of a section: its index there and its 40 bytes. */
export interface Block {
  readonly index: number;
  readonly bytes: DataView;
}

/** The fluid blocks of a section's `fluids`. */
export const blocks = (fluids: Uint8Array | undefined): ReadonlyArray<Block> => {
  if (fluids === undefined) return [];
  const out: Array<Block> = [];
  for (let at = 0; at + size <= fluids.length; at += size) {
    const bytes = new DataView(fluids.buffer, fluids.byteOffset + at, size);
    out.push({ index: bytes.getUint16(0, true), bytes });
  }
  return out;
};

const f = Math.fround;
const offs = f(0.001);

/** `ARGB.scaleRGB`: each color channel times `scale`, cut to an integer. */
const scaleRGB = (color: number, scale: number) => {
  const channel = (shift: number) => Math.min(255, Math.max(0, Math.trunc(((color >>> shift) & 0xff) * scale)));
  return ((color & 0xff000000) | (channel(16) << 16) | (channel(8) << 8) | channel(0)) >>> 0;
};

/** The quads of the fluid block `block` at `x, y, z` within its section, in the order the client writes them. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- per fluid block in the mesher; with six arguments dual would apply `arguments` on every call
export const quads = (block: Block, facts: World.FluidFacts, shades: Environment.Shades, x: number, y: number, z: number): Array<Quad> => {
  const bytes = block.bytes;
  const faces = bytes.getUint8(2), flags = bytes.getUint8(3);
  let northWest = bytes.getFloat32(4, true), southWest = bytes.getFloat32(8, true);
  let southEast = bytes.getFloat32(12, true), northEast = bytes.getFloat32(16, true);
  const s = bytes.getFloat32(20, true), c = bytes.getFloat32(24, true);
  const tint = bytes.getUint32(28, true), light = bytes.getUint32(32, true), lightBelow = bytes.getUint32(36, true);
  const layer = facts.layer;
  const renderDown = (faces & 1) !== 0, top = (faces & 2) !== 0;
  const bottomOffs = renderDown ? offs : 0;
  const out: Array<Quad> = [];
  /** `addFace`: four corners, and for `back` the same again the other way round. */
  const face = (sprite: string, corners: ReadonlyArray<readonly [number, number, number, number, number]>, color: number, lightCoords: number, back: boolean) => {
    const quad = (order: ReadonlyArray<number>) => out.push({
      layer, sprite, color, light: lightCoords,
      positions: Array.flatMap(order, (at) => corners[at].slice(0, 3)),
      uvs: Array.flatMap(order, (at) => corners[at].slice(3)),
    });
    quad([0, 1, 2, 3]);
    if (back) quad([0, 3, 2, 1]);
  };

  if (top) {
    northWest = f(northWest - offs);
    southWest = f(southWest - offs);
    southEast = f(southEast - offs);
    northEast = f(northEast - offs);
    const flowing = (flags & 1) !== 0;
    // Still: the sprite as it is; flowing: turned toward the flow, a quarter of it.
    const [u00, v00, u01, v01, u10, v10, u11, v11] = flowing
      ? [f(0.5 + f(-c - s)), f(0.5 + f(-c + s)), f(0.5 + f(-c + s)), f(0.5 + f(c + s)), f(0.5 + f(c + s)), f(0.5 + f(c - s)), f(0.5 + f(c - s)), f(0.5 + f(-c - s))]
      : [0, 0, 0, 1, 1, 1, 1, 0];
    face(flowing ? facts.flowing : facts.still, [
      [x, f(y + northWest), z, u00, v00],
      [x, f(y + southWest), z + 1, u01, v01],
      [x + 1, f(y + southEast), z + 1, u10, v10],
      [x + 1, f(y + northEast), z, u11, v11],
    ], scaleRGB(tint, shades.up), light, (flags & 2) !== 0);
  }

  if (renderDown) {
    face(facts.still, [
      [x, f(y + bottomOffs), z, 0, 0],
      [x + 1, f(y + bottomOffs), z, 1, 0],
      [x + 1, f(y + bottomOffs), z + 1, 1, 1],
      [x, f(y + bottomOffs), z + 1, 0, 1],
    ], scaleRGB(tint, shades.down), lightBelow, false);
  }

  const sides = [
    [northWest, northEast, x, f(z + offs), x + 1, f(z + offs), shades.north],
    [southEast, southWest, x + 1, f(z + 1 - offs), x, f(z + 1 - offs), shades.north],
    [southWest, northWest, f(x + offs), z + 1, f(x + offs), z, shades.west],
    [northEast, southEast, f(x + 1 - offs), z, f(x + 1 - offs), z + 1, shades.west],
  ] as const;
  for (let side = 0; side < sides.length; side++) {
    const [h0, h1, x0, z0, x1, z1, shade] = sides[side];
    if ((faces & (4 << side)) === 0) continue;
    const overlay = (flags & (4 << side)) !== 0 && facts.overlay !== null;
    const v01 = f(f(1 - h0) * 0.5), v02 = f(f(1 - h1) * 0.5);
    face(overlay ? facts.overlay : facts.flowing, [
      [x0, f(y + h0), z0, 0, v01],
      [x1, f(y + h1), z1, 0.5, v02],
      [x1, f(y + bottomOffs), z1, 0.5, 0.5],
      [x0, f(y + bottomOffs), z0, 0, 0.5],
    ], scaleRGB(tint, f(shades.up * shade)), light, !overlay);
  }
  return out;
};
