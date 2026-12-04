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

/** Picks a variant by weight from a seed (the block position's hash, in the renderer). */
export const pick = (part: Part, seed: number): Variant => {
  if (part.length === 1) return part[0]!;
  const total = part.reduce((sum, v) => sum + v.weight, 0);
  let at = Math.abs(seed) % total;
  for (const v of part) {
    if (at < v.weight) return v;
    at -= v.weight;
  }
  return part[0]!;
};
