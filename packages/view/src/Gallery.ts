import { Array, Effect, Record, String } from "effect";
import type * as Assets from "./Assets.ts";
import * as BlockState from "./BlockState.ts";
import type { Shades } from "./Environment.ts";
import * as Lighter from "./Lighter.ts";
import type * as Mesh from "./Mesh.ts";
import * as Model from "./Model.ts";
import * as Png from "./Png.ts";
import * as Sprite from "./Sprite.ts";

/**
 * Every block of a version side by side, for checking the look against the client: each block in
 * the first state its blockstate file names, in rows sorted by name. Tinted faces take the plains
 * grass color from the colormap; in a world, tints come from the client with the world stream.
 */

/** The sprites of `assets`, decoded and prepared. */
export const sprites = Effect.fn("Gallery.sprites")(function* (assets: Assets.Assets) {
  return yield* Effect.forEach(assets.sprites, ([id, sprite]) =>
    Effect.map(Png.decode(sprite.png), (image) => Sprite.contents(id, image, sprite.mcmeta)), { concurrency: 16 });
});

/** The first state a blockstate file names: its first variant key, or no properties for multipart. */
const firstState = (definition: BlockState.BlockStateJson): BlockState.Properties => {
  const key = (definition.variants === undefined ? undefined : Record.keys(definition.variants)[0]) ?? "";
  return Record.fromEntries(Array.map(Array.filter(String.split(key, ","), (pair) => String.includes(pair, "=")), BlockState.property));
};

export interface Layout {
  readonly blocks: ReadonlyArray<Mesh.Placed & { readonly name: string }>;
  readonly columns: number;
}

/** Places each block two apart, `columns` per row, on the x/z plane at y 0, lit as in the open. */
export const layout = Effect.fn("Gallery.layout")(function* (assets: Assets.Assets, shades: Shades, columns = 40) {
  const grassMap = assets.colormaps.get("grass");
  if (grassMap === undefined) return yield* Effect.die(new Error(`The ${assets.version} assets have no grass colormap`));
  const grass = yield* Png.decode(grassMap);
  // GrassColor.get(0.5, 1.0): x = (1 - temperature) * 255, y = (1 - downfall * temperature) * 255.
  const plains = grass.pixels[127 * grass.width + 127];
  // In the open at full daylight: sky light 15, no block light (`LightCoordsUtil.pack(0, 15)`).
  const daylight = 15 << 20;
  const definitions = [...assets.blockstates].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const blocks = Array.flatMap(definitions, ([name, definition], index) => {
    const x = (index % columns) * 2, z = Math.floor(index / columns) * 2;
    const quads = Array.flatMap(
      BlockState.choose(definition, firstState(definition), BlockState.seed(x, 0, z)),
      (variant) => Model.bake(Model.resolve(assets.models, variant.model), variant).quads,
    );
    return quads.length === 0 ? [] : [{ name, x, y: 0, z, quads, tint: () => plains, lit: (quad: Model.Quad) => Lighter.plain(quad, shades, daylight) }];
  });
  return { blocks, columns } satisfies Layout;
});

