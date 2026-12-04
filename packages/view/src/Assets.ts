import { Effect, Schema } from "effect";
import type { BlockStateJson } from "./BlockState.ts";
import type { ModelJson } from "./Model.ts";
import * as Mojang from "./Mojang.ts";
import * as Zip from "./Zip.ts";

/**
 * Everything the browser needs to draw blocks, read from a client JAR: blockstates, block models,
 * the block atlas' sprites with their animations, and the colormaps. Which files those are comes
 * from the JAR itself (the atlas definition), so a new Minecraft version needs no change here.
 */

const root = "assets/minecraft/";

export interface Animation {
  readonly frametime?: number;
  readonly interpolate?: boolean;
  readonly frames?: ReadonlyArray<number | { readonly index: number; readonly time?: number }>;
  readonly width?: number;
  readonly height?: number;
}

export interface Sprite {
  readonly png: Uint8Array;
  readonly animation: Animation | undefined;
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
  const first = yield* Zip.read(archive, [atlasFile, ...under(`${root}blockstates/`, ".json"), ...under(`${root}models/block/`, ".json")]);
  const atlas = yield* Schema.decodeUnknownEffect(Atlas)(decoder.decode(first.get(atlasFile) ?? new Uint8Array()));
  const sprites = atlasSprites(names, atlas.sources);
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
      return png === undefined ? [] : [[id, { png, animation: meta === undefined ? undefined : (json(meta) as { animation?: Animation }).animation }] as const];
    })),
    colormaps: new Map(colormaps.flatMap((file) => {
      const png = second.get(file);
      return png === undefined ? [] : [[file.slice(`${root}textures/colormap/`.length, -4), png] as const];
    })),
  } satisfies Assets;
});

/** The assets of a Minecraft version (the latest release when omitted), straight from Mojang. */
export const load = Effect.fn("Assets.load")(function* (version?: string) {
  const jar = yield* Mojang.clientJar(version);
  const archive = yield* Zip.open(jar.url, jar.size);
  return yield* read(archive, jar.version);
});
