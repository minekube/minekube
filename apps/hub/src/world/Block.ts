import { Array, Order, Predicate, Record, Schema, String } from "effect";

// Block states as values: `{ id, properties }`, written once and compared by value. A world tree names blocks this
// way, and every block it places is interned here to a small number, the index the rasterizer, the composer and the
// platform share, so the hot loops move 16-bit numbers and never strings. A region's rotation and mirror turn the
// states it places: `facing`, `axis`, `rotation`, the sides of fences and walls, rail shapes, stair shapes and door
// hinges follow it, as Minecraft's own `BlockState.rotate` and `mirror` do.

/** A block's key as Minecraft names it, `minecraft:oak_stairs`: every block the platform's registry knows. */
export type BlockId = `minecraft:${Lowercase<Extract<Exclude<keyof net.minestom.server.instance.block.BlockKeys$static, "class">, string>>}`;

/** A block's properties as Minecraft writes them, `{ facing: "east", half: "bottom" }`; left out, the block's defaults. */
export type Properties = Readonly<Record<string, string>>;

/** A block state: its key and the properties that differ from its defaults. */
export interface BlockState {
  readonly id: BlockId;
  readonly properties?: Properties | undefined;
}

/** The data form of a `BlockState`, for props, recordings and structure files. */
export const BlockState = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/)),
  properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

/** A block state, or a block by its key alone. */
export type Block = BlockState | BlockId;

/** What a `Block` is as data, its key any string: what props, recordings and structure files hold. */
export type BlockData = typeof BlockState.Type | string;

/** `id` with `properties`: `of("minecraft:oak_stairs", { facing: "east" })`. */
export const of = (id: BlockId, properties?: Properties): BlockState => (properties === undefined ? { id } : { id, properties });

const keyed = /^([a-z0-9_.-]+:[a-z0-9_./-]+)(?:\[(.*)\])?$/;

/**
 * The state Minecraft writes as `minecraft:oak_stairs[facing=east,half=bottom]`, or undefined when it is not one.
 * Names it does not know are the platform's to refuse when it places the block.
 */
export const parse = (text: string): { readonly id: string; readonly properties: Properties } | undefined => {
  const match = keyed.exec(String.trim(text));
  if (match === null) return undefined;
  const properties: Record<string, string> = {};
  for (const pair of match[2] === undefined || match[2] === "" ? [] : String.split(match[2], ",")) {
    const [name, value] = String.split(pair, "=");
    if (name === undefined || value === undefined) return undefined;
    properties[String.trim(name)] = String.trim(value);
  }
  return { id: match[1] ?? "", properties };
};

/** The state as Minecraft writes it, its properties in name order: the key it is interned by. */
export const format = (id: string, properties: Properties | undefined): string => {
  if (properties === undefined) return id;
  const names = Array.sort(Record.keys(properties), Order.String);
  if (names.length === 0) return id;
  return `${id}[${Array.join(Array.map(names, (name) => `${name}=${properties[name]}`), ",")}]`;
};

/** The state of `block`, as Minecraft writes it. */
export const text = (block: BlockData): string => (Predicate.isString(block) ? block : format(block.id, block.properties));

// The interned states. 0 is no block at all (nothing placed: what is below shows); 1 is air, which carves.

const keys: Array<string> = ["", "minecraft:air"];
const parsed: Array<{ readonly id: string; readonly properties: Properties }> = [{ id: "", properties: {} }, { id: "minecraft:air", properties: {} }];
const numbers = new Map<string, number>([["minecraft:air", 1]]);

/** No block: nothing placed there. */
export const none = 0;
/** Air, which a shape places to carve what is below it. */
export const air = 1;

/** The number of the state Minecraft writes as `key` (properties in name order), interned on first use. */
export const internKey = (key: string): number => {
  const known = numbers.get(key);
  if (known !== undefined) return known;
  const state = parse(key);
  const canonical = state === undefined ? key : format(state.id, state.properties);
  const again = numbers.get(canonical);
  if (again !== undefined) {
    numbers.set(key, again);
    return again;
  }
  const id = keys.length;
  if (id > 0xffff) throw new Error("More than 65535 block states in one world");
  keys.push(canonical);
  parsed.push(state ?? { id: canonical, properties: {} });
  numbers.set(canonical, id);
  numbers.set(key, id);
  return id;
};

/** The number of `block`, interned on first use. */
export const intern = (block: BlockData): number => internKey(text(block));

/** The state numbered `id`, as Minecraft writes it. */
export const keyOf = (id: number): string => keys[id] ?? "minecraft:air";

/** The key and properties of the state numbered `id`. */
export const stateOf = (id: number): { readonly id: string; readonly properties: Properties } => parsed[id] ?? { id: "minecraft:air", properties: {} };

/** How many states are interned, `none` and `air` included. */
export const count = (): number => keys.length;

// Orientations: the eight ways a region can turn its contents on the horizontal plane, a mirror of x (east and west
// swap) and then a quarter turn clockwise seen from above, `turns` times. North is -z, east +x.

/** A mirror of x and then `turns` quarter turns clockwise, as one of eight numbers: `turns + 4 * mirrored`. */
export type Orientation = number;

export const identity: Orientation = 0;

export const orientation = (turns: number, mirrored: boolean): Orientation => (((turns % 4) + 4) % 4) + (mirrored ? 4 : 0);
export const turnsOf = (o: Orientation): number => o & 3;
export const mirroredOf = (o: Orientation): boolean => o >= 4;

/** `outer` after `inner`: what a region turned by `outer` holding one turned by `inner` does to the inner one's blocks. */
export const compose = (outer: Orientation, inner: Orientation): Orientation => {
  // R1 F1 R2 F2 = R1 R2^-1 F1 F2 when F1 mirrors, as a mirror reverses the turn after it.
  const turns = mirroredOf(outer) ? turnsOf(outer) - turnsOf(inner) : turnsOf(outer) + turnsOf(inner);
  return orientation(turns, mirroredOf(outer) !== mirroredOf(inner));
};

/** Where `orientation` takes the horizontal offset `x`, `z`. */
export const turn = (o: Orientation, x: number, z: number): readonly [number, number] => {
  let px = mirroredOf(o) ? -x : x;
  let pz = z;
  for (let step = 0; step < turnsOf(o); step++) [px, pz] = [-pz, px];
  return [px, pz];
};

const horizontal: Readonly<Record<string, readonly [number, number]>> = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
const named = (x: number, z: number): string => (x === 1 ? "east" : x === -1 ? "west" : z === 1 ? "south" : "north");

/** The direction `direction` points to once turned; `up`, `down` and other words stay. */
const turnDirection = (o: Orientation, direction: string): string => {
  const vector = horizontal[direction];
  if (vector === undefined) return direction;
  const [x, z] = turn(o, vector[0], vector[1]);
  return named(x, z);
};

const swapSides: Readonly<Record<string, string>> = { left: "right", right: "left", inner_left: "inner_right", inner_right: "inner_left", outer_left: "outer_right", outer_right: "outer_left" };

/** Rail shapes name two directions, the one along z first: `north_east`, `east_west`, `ascending_north`. */
const turnRail = (o: Orientation, shape: string): string => {
  if (String.startsWith(shape, "ascending_")) return `ascending_${turnDirection(o, String.slice(shape, "ascending_".length))}`;
  const [a, b] = String.split(shape, "_");
  if (a === undefined || b === undefined) return shape;
  const ends = [turnDirection(o, a), turnDirection(o, b)];
  const order = (direction: string) => (direction === "north" ? 0 : direction === "south" ? 1 : direction === "east" ? 2 : 3);
  const [first, second] = Array.sort(ends, Order.mapInput(Order.Number, order));
  return `${first}_${second}`;
};

const railed = (id: string) => String.endsWith(id, "rail");

/** The properties of a state of block `id` once turned by `orientation`. */
export const turnProperties = (o: Orientation, id: string, properties: Properties): Properties => {
  if (o === identity) return properties;
  const out: Record<string, string> = {};
  const odd = turnsOf(o) % 2 === 1;
  for (const [name, value] of Record.toEntries(properties)) {
    if (name === "facing" || name === "horizontal_facing") out[name] = turnDirection(o, value);
    else if (name === "axis") out[name] = odd && value === "x" ? "z" : odd && value === "z" ? "x" : value;
    else if (name === "rotation") {
      // Sixteenths of a turn clockwise from south; a mirror of x keeps south and north and swaps east and west.
      const at = Number(value);
      const mirrored = mirroredOf(o) ? (16 - at) % 16 : at;
      out[name] = `${(mirrored + 4 * turnsOf(o)) % 16}`;
    } else if (name === "shape" && railed(id)) out[name] = turnRail(o, value);
    else if (name === "shape" || name === "hinge" || (name === "type" && (value === "left" || value === "right"))) {
      out[name] = mirroredOf(o) ? (swapSides[value] ?? value) : value;
    } else if (name === "orientation") out[name] = Array.join(Array.map(String.split(value, "_"), (word) => turnDirection(o, word)), "_");
    else if (horizontal[name] !== undefined) out[turnDirection(o, name)] = value;
    else out[name] = value;
  }
  return out;
};

const turned = new Map<number, number>();

/** The state numbered `id` turned by `orientation`, interned. */
export const turnState = (o: Orientation, id: number): number => {
  if (o === identity || id <= air) return id;
  const key = id * 8 + o;
  const known = turned.get(key);
  if (known !== undefined) return known;
  const state = stateOf(id);
  const out = internKey(format(state.id, turnProperties(o, state.id, state.properties)));
  turned.set(key, out);
  return out;
};

const withCache = new Map<string, number>();

/** The state numbered `id` with `properties` set over its own, interned. */
export const withProperties = (id: number, properties: Properties): number => {
  const cacheKey = `${id}|${format("", properties)}`;
  const known = withCache.get(cacheKey);
  if (known !== undefined) return known;
  const state = stateOf(id);
  const out = internKey(format(state.id, { ...state.properties, ...properties }));
  withCache.set(cacheKey, out);
  return out;
};
