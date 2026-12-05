import { Schema } from "effect";
import { modelId, type VariantTransform } from "./Model.ts";

/**
 * Blockstate definitions (assets/minecraft/blockstates) and which models a state shows, following
 * the 26.3 client (`BlockStateModelDispatcher`, `VariantSelector`, `KeyValueCondition`,
 * `CombinedCondition`). States are plain property maps, as the world stream sends them.
 */

export type Properties = Readonly<Record<string, string>>;

/** `facing=east` as its key and value. */
export const property = (pair: string): readonly [string, string] => {
  const [key, value] = pair.split("=", 2);
  return [key, value];
};

const VariantJson = Schema.Struct({
  model: Schema.String,
  x: Schema.optionalKey(Schema.Finite),
  y: Schema.optionalKey(Schema.Finite),
  z: Schema.optionalKey(Schema.Finite),
  uvlock: Schema.optionalKey(Schema.Boolean),
  weight: Schema.optionalKey(Schema.Finite),
});
type VariantJson = typeof VariantJson.Type;
const Apply = Schema.Union([VariantJson, Schema.Array(VariantJson)]);

type ConditionJson = { readonly OR: ReadonlyArray<ConditionJson> } | { readonly AND: ReadonlyArray<ConditionJson> } | Readonly<Record<string, string | boolean | number>>;
const ConditionJson: Schema.Codec<ConditionJson> = Schema.Union([
  Schema.Struct({ OR: Schema.Array(Schema.suspend(() => ConditionJson)) }),
  Schema.Struct({ AND: Schema.Array(Schema.suspend(() => ConditionJson)) }),
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean, Schema.Finite])),
]);

/** A file of assets/minecraft/blockstates. */
export const BlockStateJson = Schema.Struct({
  variants: Schema.optionalKey(Schema.Record(Schema.String, Apply)),
  multipart: Schema.optionalKey(Schema.Array(Schema.Struct({ when: Schema.optionalKey(ConditionJson), apply: Apply }))),
});
export type BlockStateJson = typeof BlockStateJson.Type;

/** A model to draw with its rotation; `weight` picks among alternatives. */
export interface Variant extends VariantTransform {
  readonly model: string;
  readonly weight: number;
}

/** One part of a block's look: one of `variants` is drawn, picked by weight from the block's position. */
export type Part = ReadonlyArray<Variant>;

const quarters = (degrees: number | undefined) => ((((degrees ?? 0) % 360) + 360) % 360) / 90;

const variant = (json: VariantJson): Variant => ({
  model: modelId(json.model),
  x: quarters(json.x),
  y: quarters(json.y),
  z: quarters(json.z),
  uvlock: json.uvlock === true,
  weight: json.weight ?? 1,
});
const isList = (json: VariantJson | ReadonlyArray<VariantJson>): json is ReadonlyArray<VariantJson> => Array.isArray(json);
const part = (json: VariantJson | ReadonlyArray<VariantJson>): Part => (isList(json) ? json : [json]).map(variant);

/** `facing=east,half=top`: every named property must match; `""` matches every state. */
const selectorMatches = (selector: string, properties: Properties) =>
  selector.split(",").every((pair) => {
    if (pair === "") return true;
    const [key, ...values] = pair.split("=");
    return values.length > 0 && properties[key] === values[0];
  });

/** `{"OR": [...]}`, `{"AND": [...]}`, or `{"north": "side|up", "east": "!none"}`. */
const conditionMatches = (condition: ConditionJson, properties: Properties): boolean => {
  if ("OR" in condition && Array.isArray(condition.OR)) return (condition.OR as ReadonlyArray<ConditionJson>).some((inner) => conditionMatches(inner, properties));
  if ("AND" in condition && Array.isArray(condition.AND)) return (condition.AND as ReadonlyArray<ConditionJson>).every((inner) => conditionMatches(inner, properties));
  return Object.entries(condition).every(([key, terms]) => {
    const value = properties[key];
    return String(terms).split("|").some((term) => (term.startsWith("!") ? value !== term.slice(1) : value === term));
  });
};

/** The parts a state is drawn with: one for a `variants` state (the last matching key wins, as in the client), any number for `multipart`. */
export const parts = (definition: BlockStateJson, properties: Properties): ReadonlyArray<Part> => {
  if (definition.variants !== undefined) {
    let found: Part | undefined;
    for (const [selector, json] of Object.entries(definition.variants)) if (selectorMatches(selector, properties)) found = part(json);
    return found === undefined ? [] : [found];
  }
  return (definition.multipart ?? []).filter((entry) => entry.when === undefined || conditionMatches(entry.when, properties)).map((entry) => part(entry.apply));
};

/** Every model a definition can show. */
export const models = (definition: BlockStateJson): ReadonlySet<string> =>
  new Set([...Object.values(definition.variants ?? {}), ...(definition.multipart ?? []).map((entry) => entry.apply)].flatMap((json) => part(json).map((v) => v.model)));

// Java's `Random` reads only the low 48 bits of a seed, so seeds here are those bits as a number
// (exact below 2^53), and 48-bit products are split so that no step loses a bit.

const two24 = 0x1000000, two32 = 0x100000000, two48 = 0x1000000000000;

/** `a * b mod 2^48` for `a < 2^48` and `b < 2^36`. */
const multiply48 = (a: number, b: number) => {
  const aLow = a % two24, aHigh = Math.floor(a / two24);
  const bLow = b % two24, bHigh = Math.floor(b / two24);
  const middle = (aLow * bHigh + aHigh * bLow) % two24;
  return (aLow * bLow + middle * two24) % two48;
};

/** `SingleThreadedRandomSource`: Java's 48-bit linear congruential generator, which picks variants. */
export class Random {
  private state = 0;
  constructor(seed: number) {
    this.setSeed(seed);
  }
  /** Seeds with the low 48 bits of a Java long, given as `0 <= seed < 2^48`. */
  setSeed(seed: number) {
    const low = seed % two24, high = Math.floor(seed / two24);
    this.state = ((low ^ 0xece66d) >>> 0) + ((high ^ 0x5de) >>> 0) * two24;
  }
  next(bits: number): number {
    this.state = (multiply48(this.state, 0x5deece66d) + 11) % two48;
    return Math.floor(this.state / 2 ** (48 - bits)) | 0;
  }
  nextInt(bound: number): number {
    if ((bound & (bound - 1)) === 0) return Math.floor((bound * this.next(31)) / 0x80000000);
    for (;;) {
      const sample = this.next(31), modulo = sample % bound;
      if (sample - modulo + (bound - 1) <= 0x7fffffff) return modulo;
    }
  }
  /** The low 48 bits of `nextLong`. */
  nextLong(): number {
    const high = this.next(32), low = this.next(32);
    return (((high & 0xffff) * two32 + low) % two48 + two48) % two48;
  }
}

// 64-bit integers as four 16-bit limbs, lowest first, for `Mth.getSeed`.
type Limbs = readonly [number, number, number, number];
const limbs = (value: number): Limbs => {
  const low = value >>> 0, high = value < 0 ? 0xffff : 0;
  return [low & 0xffff, low >>> 16, high, high];
};
/** `a * b mod 2^64`: every column sum stays far below 2^53. */
const times = (a: Limbs, b: Limbs): Limbs => {
  const c0 = a[0] * b[0];
  const c1 = a[0] * b[1] + a[1] * b[0] + Math.floor(c0 / 0x10000);
  const c2 = a[0] * b[2] + a[1] * b[1] + a[2] * b[0] + Math.floor(c1 / 0x10000);
  const c3 = a[0] * b[3] + a[1] * b[2] + a[2] * b[1] + a[3] * b[0] + Math.floor(c2 / 0x10000);
  return [c0 % 0x10000, c1 % 0x10000, c2 % 0x10000, c3 % 0x10000];
};
const plus = (a: Limbs, value: number): Limbs => {
  const c0 = a[0] + value;
  const c1 = a[1] + (c0 >>> 16);
  const c2 = a[2] + (c1 >>> 16);
  return [c0 & 0xffff, c1 & 0xffff, c2 & 0xffff, (a[3] + (c2 >>> 16)) & 0xffff];
};
const xor = (a: Limbs, b: Limbs): Limbs => [a[0] ^ b[0], a[1] ^ b[1], a[2] ^ b[2], a[3] ^ b[3]];
const factor = limbs(116129781), multiplier = limbs(42317861);

/** `Mth.getSeed`, the seed a block position renders with, as its low 48 bits. */
export const seed = (x: number, y: number, z: number): number => {
  const value = xor(xor(limbs(Math.imul(x, 3129871)), times(limbs(z), factor)), limbs(y));
  // `value * value * 42317861 + value * 11`, which is `value * (value * 42317861 + 11)` modulo 2^64.
  const mixed = times(value, plus(times(value, multiplier), 11));
  // `>> 16`, then the low 48 bits: limbs 1 to 3.
  return mixed[1] + mixed[2] * 0x10000 + mixed[3] * two32;
};

/** `WeightedList.getRandom`: a variant by weight; a part of one variant draws nothing. */
export const pick = (part: Part, random: Random): Variant => {
  if (part.length === 1) return part[0];
  let at = random.nextInt(part.reduce((sum, v) => sum + v.weight, 0));
  for (const v of part) {
    if (at < v.weight) return v;
    at -= v.weight;
  }
  return part[0];
};

/**
 * The variants a block state shows at a position with seed `seed`, as `ModelBlockRenderer` collects
 * them: one random source seeded once; for multipart, every part reseeded with the same drawn value
 * (`MultiPartModel.collectParts`).
 */
export const choose = (definition: BlockStateJson, properties: Properties, seed: number): ReadonlyArray<Variant> =>
  select(parts(definition, properties), definition.variants === undefined, seed);

/** `choose` from parts already found: one random pick per part, each from the same seed for `multipart`. */
export const select = (selected: ReadonlyArray<Part>, multipart: boolean, seed: number): ReadonlyArray<Variant> => {
  const random = new Random(seed);
  if (!multipart) return selected.map((part) => pick(part, random));
  const shared = random.nextLong();
  return selected.map((part) => {
    random.setSeed(shared);
    return pick(part, random);
  });
};

/**
 * A block state as the client writes it (`BlockState.toString`): `Block{minecraft:oak_stairs}[facing=east,half=bottom]`
 * is `oak_stairs` with those properties. Only `minecraft` blocks have assets in the JAR.
 */
export const parse = (state: string): { readonly name: string; readonly properties: Properties } | undefined => {
  const match = /^Block\{minecraft:([^}]+)\}(?:\[(.*)\])?$/.exec(state);
  if (match === null) return undefined;
  const properties = Object.fromEntries((match[2] ?? "").split(",").filter((pair) => pair !== "").map(property));
  return { name: match[1], properties };
};
