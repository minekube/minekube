import { Array } from "effect";
import { dual } from "effect/Function";
import * as Sprite from "./Sprite.ts";

/**
 * The block atlas: every sprite's first frame in one texture with its mip levels, as the client
 * prepares them. Where a sprite sits is ours to choose (the client's `Stitcher` packs differently);
 * what it contains is the client's, pixel for pixel, including the border the client draws around
 * each sprite (`1 << mipLevels` texels of its edge repeated, `animate_sprite.vsh` with a clamping
 * sampler), so filtering at a sprite's edge never reaches its neighbor. Regions are aligned to 16
 * texels, so mip level 4 still starts on whole texels.
 */

export interface Region {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Where each sprite sits, without the texture: what meshing needs, small enough to hand to a worker. */
export interface Layout {
  readonly width: number;
  readonly height: number;
  readonly regions: ReadonlyMap<string, Region>;
  readonly sprites: ReadonlyMap<string, Sprite.Contents>;
}

export interface Atlas extends Layout {
  /** RGBA8 per mip level, level 0 first. */
  readonly levels: ReadonlyArray<Uint8Array<ArrayBuffer>>;
}

/** `atlas` without its texture. */
export const layout = ({ width, height, regions, sprites }: Layout): Layout => ({ width, height, regions, sprites });

/** The sprite faces show when their texture is missing: the client's magenta and black checkers. */
export const missing: Sprite.Contents = Sprite.contents("missingno", {
  width: 16,
  height: 16,
  pixels: Uint32Array.from({ length: 256 }, (_, i) => ((i % 16 < 8) !== (Math.floor(i / 16) < 8) ? 0xff000000 : 0xfff800f8)),
}, undefined);

const align = 16;
const up = (value: number) => Math.ceil(value / align) * align;

/** Packs `sprites` (and `missing`) into shelves and renders `mipLevels` levels below the full size. */
export const stitch: {
  (mipLevels?: number): (sprites: Iterable<Sprite.Contents>) => Atlas;
  (sprites: Iterable<Sprite.Contents>, mipLevels?: number): Atlas;
} = dual((args) => typeof args[0] === "object" && args[0] !== null, (sprites: Iterable<Sprite.Contents>, mipLevels = 4): Atlas => {
  // `Stitcher`: the border, and a sprite with it rounded up to whole texels at the last mip level.
  const border = 1 << mipLevels;
  const outer = (size: number) => up(size + border * 2);
  const all = [...sprites, missing].sort((a, b) => b.height - a.height || b.width - a.width || (a.id < b.id ? -1 : 1));
  const area = Array.reduce(all, 0, (sum, sprite) => sum + outer(sprite.width) * outer(sprite.height));
  let width = align;
  while (width * width < area) width *= 2;
  width = Math.max(width, ...Array.map(all, (sprite) => outer(sprite.width)));

  const placed: Array<{ readonly sprite: Sprite.Contents; readonly region: Region }> = [];
  let x = 0, y = 0, shelf = 0;
  for (const sprite of all) {
    if (x + outer(sprite.width) > width) {
      x = 0;
      y += shelf;
      shelf = 0;
    }
    placed.push({ sprite, region: { x: x + border, y: y + border, width: sprite.width, height: sprite.height } });
    x += outer(sprite.width);
    shelf = Math.max(shelf, outer(sprite.height));
  }
  const height = up(y + shelf);
  const regions = new Map(Array.map(placed, ({ sprite, region }) => [sprite.id, region]));

  const levels = Array.makeBy(mipLevels + 1, (level) => new Uint8Array(Math.max(1, width >> level) * Math.max(1, height >> level) * 4));
  for (const { sprite, region } of placed) {
    const [frameX, frameY] = Sprite.frameOrigin(sprite, sprite.animation?.frames[0]?.index ?? 0);
    Array.forEach(Sprite.mipmaps(sprite, mipLevels), (image, level) => {
      const target = levels[level];
      const stride = Math.max(1, width >> level);
      const w = sprite.width >> level, h = sprite.height >> level;
      const fx = frameX >> level, fy = frameY >> level;
      const rx = region.x >> level, ry = region.y >> level, b = border >> level;
      // The sprite and its border: outside the sprite, its nearest edge texel.
      for (let row = -b; row < h + b; row++) {
        for (let column = -b; column < w + b; column++) {
          const sy = Math.min(h - 1, Math.max(0, row)), sx = Math.min(w - 1, Math.max(0, column));
          const pixel = image.pixels[(fy + sy) * image.width + fx + sx];
          const at = ((ry + row) * stride + rx + column) * 4;
          target[at] = (pixel >>> 16) & 0xff;
          target[at + 1] = (pixel >>> 8) & 0xff;
          target[at + 2] = pixel & 0xff;
          target[at + 3] = pixel >>> 24;
        }
      }
    });
  }
  return { width, height, levels, regions, sprites: new Map(Array.map(all, (sprite) => [sprite.id, sprite])) };
});

/** Where `sprite` sits in the atlas, or the missing sprite when the atlas does not hold it. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- per vertex through `uv` in `Mesh.build`, where dual's dispatch is not wanted
export const regionOf = (atlas: Layout, sprite: string): Region => {
  const region = atlas.regions.get(sprite) ?? atlas.regions.get(missing.id);
  if (region === undefined) throw new Error(`The atlas holds neither ${sprite} nor ${missing.id}`);
  return region;
};

/** Where `u`, `v` (0 to 1 within the sprite) land in the atlas (`TextureAtlasSprite.getU`, `getV`). */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- per vertex in `Mesh.build`; with four arguments dual would apply `arguments` on every call
export const uv = (atlas: Layout, sprite: string, u: number, v: number): readonly [number, number] => {
  const region = regionOf(atlas, sprite);
  return [(region.x + region.width * u) / atlas.width, (region.y + region.height * v) / atlas.height];
};
