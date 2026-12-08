import { Array, Effect, Option, Predicate, Record, String } from "effect";
import * as Assets from "../../../../../../packages/sdk/view/src/Assets.ts";
import * as BlockState from "../../../../../../packages/sdk/view/src/BlockState.ts";
import * as Gallery from "../../../../../../packages/sdk/view/src/Gallery.ts";
import * as Model from "../../../../../../packages/sdk/view/src/Model.ts";
import * as Sprite from "../../../../../../packages/sdk/view/src/Sprite.ts";
import type * as ViewWorld from "../../../../../../packages/sdk/view/src/World.ts";
import * as Zip from "../../../../../../packages/sdk/view/src/Zip.ts";

// What a preview needs to know of each block state, read from the client JAR's models and textures: the facts a real
// client sends in its world stream (`StateFacts`), approximated from the model's shape and its textures' transparency,
// the tints of grass and leaves in a plains biome, and colors for the cheap pictures. Only light emission is a list:
// no asset says which blocks glow. A preview is a preview; the e2e and the game are the truth.

/** A block state as the preview draws it. */
export interface Info {
  /** As the client writes it, `Block{minecraft:oak_stairs}[facing=east,half=bottom,...]`, every property the model needs. */
  readonly client: string;
  readonly facts: ViewWorld.StateFacts;
  /** Tint per tint index the model uses, 0xAARRGGBB; empty when untinted. */
  readonly tints: ReadonlyArray<number>;
  /** Colors (0xRRGGBB) of its top and its sides, tinted. */
  readonly top: number;
  readonly side: number;
  /** Whether a cheap picture draws it: false for air and blocks without a model. */
  readonly visible: boolean;
}

/** Light emission by block name (`BlockBehaviour.Properties.lightLevel`), for the blocks the hub uses and their kin. */
const emitting: ReadonlyArray<readonly [RegExp, number | ((properties: BlockState.Properties) => number)]> = [
  [/^(glowstone|sea_lantern|shroomlight|jack_o_lantern|beacon|lava|(ochre|verdant|pearlescent)_froglight|conduit|end_gateway|end_portal)$/, 15],
  [/^lantern$/, 15],
  [/^soul_(lantern|torch|wall_torch|campfire)$/, 10],
  [/^(torch|wall_torch|end_rod|copper_torch|copper_wall_torch)$/, 14],
  [/^campfire$/, (p) => (p["lit"] === "true" ? 15 : 0)],
  [/^(redstone_lamp|(waxed_)?(exposed_|weathered_|oxidized_)?copper_bulb)$/, (p) => (p["lit"] === "true" ? 15 : 0)],
  [/^(.+_)?candle$/, (p) => (p["lit"] === "true" ? 3 * Number(p["candles"] ?? "1") : 0)],
  [/^light$/, (p) => Number(p["level"] ?? "15")],
  [/^crying_obsidian$/, 10],
  [/^glow_lichen$/, 7],
  [/^amethyst_cluster$/, 5],
  [/^magma_block$/, 3],
  [/^(copper|exposed_copper|weathered_copper|oxidized_copper)_lantern$/, 15],
];

const emission = (name: string, properties: BlockState.Properties): number => {
  for (const [pattern, level] of emitting) if (pattern.test(name)) return typeof level === "number" ? level : level(properties);
  return 0;
};

/** Plains colors from the colormaps' usual corner: grass, foliage, and the fixed ones. */
const tintOf = (name: string): number => {
  if (String.includes(name, "spruce")) return 0xff619961;
  if (String.includes(name, "birch")) return 0xff80a755;
  if (String.includes(name, "water")) return 0xff3f76e4;
  if (name === "lily_pad") return 0xff208030;
  if (String.includes(name, "leaves") || String.includes(name, "vine")) return 0xff77ab2f;
  return 0xff91bd59;
};

/** Values a property usually has when a state does not say, in order of preference. */
const usual = ["false", "none", "straight", "bottom", "lower", "floor", "single", "north_south", "y", "north", "0", "1", "low", "side", "head", "left"];

/** Every value each property takes in a blockstate file. */
const propertyValues = (definition: BlockState.BlockStateJson): ReadonlyMap<string, ReadonlyArray<string>> => {
  const values = new Map<string, Array<string>>();
  const add = (key: string, value: string) => {
    const list = values.get(key) ?? [];
    if (!Array.contains(list, value)) list.push(value);
    values.set(key, list);
  };
  for (const selector of Record.keys(definition.variants ?? {})) {
    for (const pair of String.split(selector, ",")) {
      const [key, value] = String.split(pair, "=");
      if (value !== undefined && key !== "") add(key, value);
    }
  }
  const visit = (condition: unknown) => {
    if (!Predicate.isObject(condition)) return;
    for (const [key, terms] of Record.toEntries(condition)) {
      if (key === "OR" || key === "AND") {
        if (Array.isArray(terms)) for (const inner of terms) visit(inner);
        continue;
      }
      for (const term of String.split(globalThis.String(terms), "|")) add(key, String.startsWith(term, "!") ? String.slice(term, 1) : term);
    }
  };
  for (const entry of definition.multipart ?? []) visit(entry.when);
  return values;
};

const average = (sprite: Sprite.Contents | undefined): number => {
  if (sprite === undefined) return 0x808080;
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = 0; y < sprite.height; y++) {
    for (let x = 0; x < sprite.width; x++) {
      const pixel = sprite.image.pixels[y * sprite.image.width + x];
      if (pixel >>> 24 < 128) continue;
      r += (pixel >>> 16) & 0xff;
      g += (pixel >>> 8) & 0xff;
      b += pixel & 0xff;
      n++;
    }
  }
  return n === 0 ? 0x808080 : (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n);
};

const multiply = (color: number, tint: number) =>
  (Math.round((((color >>> 16) & 0xff) * ((tint >>> 16) & 0xff)) / 255) << 16) |
  (Math.round((((color >>> 8) & 0xff) * ((tint >>> 8) & 0xff)) / 255) << 8) |
  Math.round(((color & 0xff) * (tint & 0xff)) / 255);

const airInfo: Info = {
  client: "Block{minecraft:air}",
  facts: { state: "Block{minecraft:air}", lightEmission: 0, emissiveRendering: false, solidRender: false, lightPermeable: true, shadeBrightness: 1, fullBlock: false },
  tints: [],
  top: 0,
  side: 0,
  visible: false,
};

export interface Table {
  readonly assets: Assets.Assets;
  /** What the preview knows of a state as Minecraft writes it, `minecraft:oak_stairs[facing=east]`. */
  readonly info: (state: string) => Info;
}

/** The facts of block states from the client JAR at `jar`, worked out once per state. */
export const load = Effect.fn("Facts.load")(function* (jar: string) {
  const bytes = yield* Effect.promise(() => Bun.file(jar).bytes());
  const zip = yield* Zip.open(bytes);
  const assets = yield* Assets.read(zip, "26.3");
  const decoded = yield* Gallery.sprites(assets);
  const sprites = new Map(Array.map(decoded, (sprite) => [sprite.id, sprite] as const));
  const known = new Map<string, Info>();
  const colors = new Map<string, number>();
  const colorOf = (id: string) => {
    let color = colors.get(id);
    if (color === undefined) colors.set(id, (color = average(sprites.get(id))));
    return color;
  };

  const work = (state: string): Info => {
    const match = /^minecraft:([a-z0-9_]+)(?:\[(.*)\])?$/.exec(state);
    const name = match?.[1] ?? "air";
    if (name === "air" || name === "cave_air" || name === "void_air") return airInfo;
    const given: Record<string, string> = {};
    for (const pair of String.split(match?.[2] ?? "", ",")) {
      const [key, value] = String.split(pair, "=");
      if (value !== undefined && key !== "") given[key] = value;
    }
    const definition = assets.blockstates.get(name);
    const properties: Record<string, string> = { ...given };
    if (definition !== undefined) {
      for (const [key, values] of propertyValues(definition)) {
        if (properties[key] !== undefined) continue;
        // A multipart file names only the values that add a part: a fence's sides say "true", a wall's "low|tall".
        const known = definition.multipart === undefined ? values : [...values, "false", "none"];
        properties[key] = Option.getOrUndefined(Array.findFirst(usual, (value) => Array.contains(known, value))) ?? values[0] ?? "";
      }
    }
    const listed = Array.map(Record.toEntries(properties), ([key, value]) => `${key}=${value}`);
    const client = listed.length === 0 ? `Block{minecraft:${name}}` : `Block{minecraft:${name}}[${Array.join(listed, ",")}]`;
    const quads: Array<Model.Quad> = [];
    let full = false;
    for (const part of definition === undefined ? [] : BlockState.parts(definition, properties)) {
      const variant = part[0];
      if (variant === undefined) continue;
      const resolved = Model.resolve(assets.models, variant.model);
      full ||= Array.some(resolved.elements, (element) =>
        element.rotation === undefined && element.from[0] === 0 && element.from[1] === 0 && element.from[2] === 0 && element.to[0] === 16 && element.to[1] === 16 && element.to[2] === 16);
      for (const quad of Model.bake(resolved, variant).quads) quads.push(quad);
    }
    const layerOf = (quad: Model.Quad) => {
      const sprite = sprites.get(quad.material.sprite);
      return sprite === undefined ? "SOLID" : Sprite.layer(sprite, quad.uvRect, quad.material.forceTranslucent);
    };
    const solid = full && quads.length > 0 && Array.every(quads, (quad) => layerOf(quad) === "SOLID");
    const tintIndices = Array.filter(Array.map(quads, (quad) => quad.tintIndex), (index) => index >= 0);
    const tint = tintOf(name);
    const tints = tintIndices.length === 0 ? [] : Array.makeBy(Math.max(...tintIndices) + 1, () => tint);
    const colored = (direction: Model.Direction | undefined) => {
      const quad = Option.getOrUndefined(Array.findFirst(quads, (q) => direction === undefined || q.direction === direction)) ?? quads[0];
      if (quad === undefined) return 0x808080;
      const color = colorOf(quad.material.sprite);
      return quad.tintIndex >= 0 ? multiply(color, tint) : color;
    };
    const lightEmission = emission(name, properties);
    return {
      client,
      facts: { state: client, lightEmission, emissiveRendering: false, solidRender: solid, lightPermeable: !solid, shadeBrightness: full ? 0.2 : 1, fullBlock: full },
      tints,
      top: colored("up"),
      side: Array.some(quads, (q) => q.direction === "north") ? colored("north") : colored(undefined),
      visible: quads.length > 0,
    };
  };

  return {
    assets,
    info: (state) => {
      let info = known.get(state);
      if (info === undefined) known.set(state, (info = work(state)));
      return info;
    },
  } satisfies Table;
});
