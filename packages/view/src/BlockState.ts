import { modelId, type VariantTransform } from "./Model.ts";

/**
 * Blockstate definitions (assets/minecraft/blockstates) and which models a state shows, following
 * the 26.3 client (`BlockStateModelDispatcher`, `VariantSelector`, `KeyValueCondition`,
 * `CombinedCondition`). States are plain property maps, as the world stream sends them.
 */

export type Properties = Readonly<Record<string, string>>;

interface VariantJson {
  readonly model: string;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly uvlock?: boolean;
  readonly weight?: number;
}
type ConditionJson = { readonly OR: ReadonlyArray<ConditionJson> } | { readonly AND: ReadonlyArray<ConditionJson> } | Readonly<Record<string, string | boolean | number>>;

export interface BlockStateJson {
  readonly variants?: Readonly<Record<string, VariantJson | ReadonlyArray<VariantJson>>>;
  readonly multipart?: ReadonlyArray<{ readonly when?: ConditionJson; readonly apply: VariantJson | ReadonlyArray<VariantJson> }>;
}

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
const part = (json: VariantJson | ReadonlyArray<VariantJson>): Part => (Array.isArray(json) ? json : [json as VariantJson]).map(variant);

/** `facing=east,half=top`: every named property must match; `""` matches every state. */
const selectorMatches = (selector: string, properties: Properties) =>
  selector.split(",").every((pair) => {
    if (pair === "") return true;
    const [key, value] = pair.split("=", 2) as [string, string | undefined];
    return value !== undefined && properties[key] === value;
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

/** `SingleThreadedRandomSource`: Java's 48-bit linear congruential generator, which picks variants. */
export class Random {
  private state = 0n;
  constructor(seed: bigint) {
    this.setSeed(seed);
  }
  setSeed(seed: bigint) {
    this.state = (seed ^ 0x5deece66dn) & 0xffffffffffffn;
  }
  next(bits: number): number {
    this.state = (this.state * 25214903917n + 11n) & 0xffffffffffffn;
    return Number(BigInt.asIntN(32, this.state >> BigInt(48 - bits)));
  }
  nextInt(bound: number): number {
    if ((bound & (bound - 1)) === 0) return Number((BigInt(bound) * BigInt(this.next(31))) >> 31n);
    for (;;) {
      const sample = this.next(31), modulo = sample % bound;
      if (sample - modulo + (bound - 1) <= 0x7fffffff) return modulo;
    }
  }
  nextLong(): bigint {
    return BigInt.asIntN(64, (BigInt(this.next(32)) << 32n) + BigInt(this.next(32)));
  }
}

/** `Mth.getSeed`: the seed a block position renders with. */
export const seed = (x: number, y: number, z: number): bigint => {
  let value = BigInt(Math.imul(x, 3129871)) ^ (BigInt(z) * 116129781n) ^ BigInt(y);
  value = BigInt.asIntN(64, value * value * 42317861n + value * 11n);
  return value >> 16n;
};

/** `WeightedList.getRandom`: a variant by weight; a part of one variant draws nothing. */
export const pick = (part: Part, random: Random): Variant => {
  if (part.length === 1) return part[0]!;
  let at = random.nextInt(part.reduce((sum, v) => sum + v.weight, 0));
  for (const v of part) {
    if (at < v.weight) return v;
    at -= v.weight;
  }
  return part[0]!;
};

/**
 * The variants a block state shows at a position with seed `seed`, as `ModelBlockRenderer` collects
 * them: one random source seeded once; for multipart, every part reseeded with the same drawn value
 * (`MultiPartModel.collectParts`).
 */
export const choose = (definition: BlockStateJson, properties: Properties, seed: bigint): ReadonlyArray<Variant> => {
  const random = new Random(seed);
  const selected = parts(definition, properties);
  if (definition.variants !== undefined) return selected.map((part) => pick(part, random));
  const shared = random.nextLong();
  return selected.map((part) => {
    random.setSeed(shared);
    return pick(part, random);
  });
};
