import { Effect, Schema } from "effect";
import type { BlockStateJson } from "./BlockState.ts";
import type { ModelJson } from "./Model.ts";
import * as SpriteContents from "./Sprite.ts";
import * as Mojang from "./Mojang.ts";
import * as Png from "./Png.ts";
import * as Zip from "./Zip.ts";

/**
 * Everything the browser needs to draw blocks, read from a client JAR: blockstates, block models,
 * the block atlas' sprites with their animations, and the colormaps. Which files those are comes
 * from the JAR itself (the atlas definition), so a new Minecraft version needs no change here.
 * Entity textures are read when an entity first needs one (`texture`).
 */

const root = "assets/minecraft/";

export interface Sprite {
  readonly png: Uint8Array;
  /** Its `.mcmeta`: animation and mipmap settings. */
  readonly mcmeta: SpriteContents.Mcmeta | undefined;
}

export interface Assets {
  readonly version: string;
  /** By block name: `oak_stairs`. */
  readonly blockstates: ReadonlyMap<string, BlockStateJson>;
  /** By model id: `block/oak_stairs`. */
  readonly models: ReadonlyMap<string, ModelJson>;
  /** By sprite id: `block/stone`. */
  readonly sprites: ReadonlyMap<string, Sprite>;
  /** By name: `grass`, `foliage`, `dry_foliage`. */
  readonly colormaps: ReadonlyMap<string, Uint8Array>;
  /** The sprites of every atlas (chests, shulker boxes, ...) by id, `entity/chest/normal`, and the file each comes from. */
  readonly atlasFiles: ReadonlyMap<string, string>;
  /** The same by atlas (`particles`, `blocks`), where ids of two atlases may be the same. */
  readonly atlases: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** The JAR, for files read later. */
  readonly archive: Zip.Archive;
}

const AtlasSource = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["minecraft:directory", "directory"]), source: Schema.String, prefix: Schema.String }),
  Schema.Struct({ type: Schema.Literals(["minecraft:single", "single"]), resource: Schema.String, sprite: Schema.optional(Schema.String) }),
  Schema.Struct({ type: Schema.String }),
]);
const Atlas = Schema.fromJsonString(Schema.Struct({ sources: Schema.Array(AtlasSource) }));

const decoder = new TextDecoder();
const json = (bytes: Uint8Array) => JSON.parse(decoder.decode(bytes)) as unknown;
const strip = (id: string) => id.replace(/^minecraft:/, "");

/** The sprite ids of the block atlas and the texture file each comes from. */
const atlasSprites = (names: Iterable<string>, sources: ReadonlyArray<typeof AtlasSource.Type>) => {
  const sprites = new Map<string, string>();
  const textures = `${root}textures/`;
  for (const source of sources) {
    if ("source" in source) {
      const directory = `${textures}${source.source}/`;
      for (const name of names) {
        if (!name.startsWith(directory) || !name.endsWith(".png")) continue;
        sprites.set(`${source.prefix}${name.slice(directory.length, -4)}`, name);
      }
    } else if ("resource" in source) {
      sprites.set(strip(source.sprite ?? source.resource), `${textures}${strip(source.resource)}.png`);
    }
  }
  return sprites;
};

/** Reads the assets out of an opened client JAR. */
export const read = Effect.fn("Assets.read")(function* (archive: Zip.Archive, version: string) {
  const names = [...archive.entries.keys()];
  const under = (prefix: string, suffix: string) => names.filter((name) => name.startsWith(prefix) && name.endsWith(suffix));
  const atlasFile = `${root}atlases/blocks.json`;
  const atlasFiles = under(`${root}atlases/`, ".json");
  const first = yield* Zip.read(archive, [...atlasFiles, ...under(`${root}blockstates/`, ".json"), ...under(`${root}models/block/`, ".json")]);
  const atlas = yield* Schema.decodeUnknownEffect(Atlas)(decoder.decode(first.get(atlasFile) ?? new Uint8Array()));
  const sprites = atlasSprites(names, atlas.sources);
  const everyAtlas = new Map<string, string>();
  const byAtlas = new Map<string, ReadonlyMap<string, string>>();
  for (const file of atlasFiles) {
    const other = yield* Schema.decodeUnknownEffect(Atlas)(decoder.decode(first.get(file)!));
    const found = atlasSprites(names, other.sources);
    byAtlas.set(file.slice(`${root}atlases/`.length, -".json".length), found);
    for (const [id, png] of found) if (!everyAtlas.has(id)) everyAtlas.set(id, png);
  }
  const colormaps = under(`${root}textures/colormap/`, ".png");
  const second = yield* Zip.read(archive, [...sprites.values(), ...[...sprites.values()].map((file) => `${file}.mcmeta`), ...colormaps]);

  const byName = <A>(prefix: string, suffix: string, files: ReadonlyMap<string, Uint8Array>, key: (rest: string) => string) =>
    new Map([...files].flatMap(([name, bytes]) => name.startsWith(prefix) && name.endsWith(suffix) ? [[key(name.slice(prefix.length, -suffix.length)), json(bytes) as A] as const] : []));

  return {
    version,
    blockstates: byName<BlockStateJson>(`${root}blockstates/`, ".json", first, (rest) => rest),
    models: byName<ModelJson>(`${root}models/`, ".json", first, (rest) => rest),
    sprites: new Map([...sprites].flatMap(([id, file]) => {
      const png = second.get(file);
      const meta = second.get(`${file}.mcmeta`);
      return png === undefined ? [] : [[id, { png, mcmeta: meta === undefined ? undefined : (json(meta) as SpriteContents.Mcmeta) }] as const];
    })),
    colormaps: new Map(colormaps.flatMap((file) => {
      const png = second.get(file);
      return png === undefined ? [] : [[file.slice(`${root}textures/colormap/`.length, -4), png] as const];
    })),
    atlasFiles: everyAtlas,
    atlases: byAtlas,
    archive,
  } satisfies Assets;
});

/** The texture `id` as its file holds it, and how it animates when it is an animated sprite. */
export const sprite = Effect.fn("Assets.sprite")(function* (assets: Assets, id: string) {
  const [namespace, path] = id.includes(":") ? (id.split(":", 2) as [string, string]) : ["minecraft", id];
  const file = path.endsWith(".png") ? `assets/${namespace}/${path}` : namespace === "minecraft" ? assets.atlasFiles.get(path) : undefined;
  if (file === undefined) return undefined;
  const files = yield* Zip.read(assets.archive, [file, `${file}.mcmeta`]);
  const png = files.get(file);
  if (png === undefined) return undefined;
  const image = yield* Png.decode(png);
  const meta = files.get(`${file}.mcmeta`);
  const contents = meta === undefined ? undefined : SpriteContents.contents(id, image, JSON.parse(new TextDecoder().decode(meta)) as SpriteContents.Mcmeta);
  return { image, animated: contents?.animation === undefined ? undefined : contents };
});

/** Frame `index` of an animated sprite. */
export const frame = (sprite: SpriteContents.Contents, index: number): Png.Image => {
  const [x0, y0] = SpriteContents.frameOrigin(sprite, index);
  const pixels = new Uint32Array(sprite.width * sprite.height);
  for (let y = 0; y < sprite.height; y++) pixels.set(sprite.image.pixels.subarray((y0 + y) * sprite.image.width + x0, (y0 + y) * sprite.image.width + x0 + sprite.width), y * sprite.width);
  return { width: sprite.width, height: sprite.height, pixels };
};

/**
 * A texture as the client names it: a file (`minecraft:textures/entity/pig/pig_temperate.png`) or a
 * sprite of an atlas (`minecraft:entity/chest/normal`). Undefined when the JAR has no such file,
 * like a player's skin downloaded at runtime.
 */
export const texture = Effect.fn("Assets.texture")(function* (assets: Assets, id: string) {
  const found = yield* sprite(assets, id);
  // An animated sprite: its first frame, as the client's atlas holds it until the animation ticks.
  return found?.animated === undefined ? found?.image : frame(found.animated, found.animated.animation!.frames[0]!.index);
});

/** The assets of a Minecraft version (the latest release when omitted), from Mojang's client JAR. */
export const load = Effect.fn("Assets.load")(function* (version?: string) {
  const jar = yield* Mojang.clientJar(version);
  return yield* read(yield* Zip.open(yield* Mojang.download(jar)), jar.version);
});
