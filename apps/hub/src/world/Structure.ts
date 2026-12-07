import { Array, Effect, Order, Schema } from "effect";
import * as Nbt from "./Nbt.ts";

// Structures: blocks that builders made in the game, with WorldEdit or Axiom, and exported. A structure is its size,
// a palette of block states and a block per cell, read from a vanilla structure file (`.nbt`, as structure blocks and
// `/place` write them) or a Sponge schematic (`.schem`, versions 2 and 3, as WorldEdit, FAWE and Axiom write them).
// A `structure` element places one; `write` turns blocks back into a `.schem` for viewers and editors.

/** A structure's blocks: cell `(y * size.z + z) * size.x + x` holds its palette index plus one, 0 where it has none. */
export const Structure = Schema.Struct({
  size: Schema.Struct({ x: Schema.Int, y: Schema.Int, z: Schema.Int }),
  /** Block states as Minecraft writes them, `minecraft:oak_stairs[facing=east]`. */
  palette: Schema.Array(Schema.String),
  blocks: Schema.instanceOf(Uint16Array),
});
export type Structure = typeof Structure.Type;

export class StructureError extends Schema.TaggedError<StructureError, { readonly brand: unique symbol }>()("StructureError", { message: Schema.String }) {}

/** Minecraft 26.3's data version, which a schematic names so editors know which blocks it means. */
export const dataVersion = 5023;

const fail = (message: string) => Effect.fail(StructureError.make({ message }));

/** The state a palette entry of a vanilla structure names: `Name` and `Properties`. */
const stateOfEntry = (entry: Nbt.Compound): string => {
  const name = Nbt.getString(entry, "Name") ?? "minecraft:air";
  const properties = Nbt.getCompound(entry, "Properties");
  if (properties === undefined || properties.value.size === 0) return name;
  const pairs: Array<string> = [];
  for (const [key, value] of properties.value) if (value.type === "string") pairs.push(`${key}=${value.value}`);
  return `${name}[${Array.join(Array.sort(pairs, Order.String), ",")}]`;
};

/** A vanilla structure file's blocks; structure voids are left out, air is kept. */
const fromVanilla = (root: Nbt.Compound) =>
  Effect.gen(function* () {
    const [x, y, z] = Nbt.getNumbers(root, "size") ?? [];
    if (x === undefined || y === undefined || z === undefined) return yield* fail("a structure without a size");
    const palettes = Nbt.getList(root, "palettes");
    const first = palettes?.[0];
    const paletteList = first?.type === "list" ? first.value : Nbt.getList(root, "palette") ?? [];
    const palette: Array<string> = [];
    for (const entry of paletteList) palette.push(entry.type === "compound" ? stateOfEntry(entry) : "minecraft:air");
    const blocks = new Uint16Array(x * y * z);
    for (const block of Nbt.getList(root, "blocks") ?? []) {
      if (block.type !== "compound") continue;
      const [bx, by, bz] = Nbt.getNumbers(block, "pos") ?? [];
      const state = Nbt.getNumber(block, "state");
      if (bx === undefined || by === undefined || bz === undefined || state === undefined) continue;
      if (bx < 0 || by < 0 || bz < 0 || bx >= x || by >= y || bz >= z) continue;
      if (palette[state] === "minecraft:structure_void") continue;
      blocks[(by * z + bz) * x + bx] = state + 1;
    }
    return { size: { x, y, z }, palette, blocks } satisfies Structure;
  });

/** Reads the unsigned LEB128 numbers a schematic packs its blocks in. */
const varints = (data: Int8Array, count: number): Uint16Array<ArrayBuffer> | undefined => {
  const out = new Uint16Array(count);
  let at = 0;
  for (let index = 0; index < count; index++) {
    let value = 0, shift = 0;
    for (;;) {
      if (at >= data.length) return undefined;
      const byte = data[at++] & 0xff;
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    out[index] = value + 1;
  }
  return out;
};

/** A Sponge schematic's blocks, version 2 (`Palette` and `BlockData` at the root) or 3 (under `Blocks`). */
const fromSponge = (schematic: Nbt.Compound) =>
  Effect.gen(function* () {
    const x = Nbt.getNumber(schematic, "Width"), y = Nbt.getNumber(schematic, "Height"), z = Nbt.getNumber(schematic, "Length");
    if (x === undefined || y === undefined || z === undefined) return yield* fail("a schematic without Width, Height and Length");
    const container = Nbt.getCompound(schematic, "Blocks") ?? schematic;
    const paletteTag = Nbt.getCompound(container, "Palette");
    const data = container.value.get(container === schematic ? "BlockData" : "Data");
    if (paletteTag === undefined || data?.type !== "byteArray") return yield* fail("a schematic without a block palette and data");
    const palette: Array<string> = [];
    for (const [state, index] of paletteTag.value) if (index.type === "int") palette[index.value] = state;
    const blocks = varints(data.value, x * y * z);
    if (blocks === undefined) return yield* fail("a schematic whose block data ends early");
    for (let index = 0; index < palette.length; index++) palette[index] ??= "minecraft:air";
    return { size: { x: x & 0xffff, y: y & 0xffff, z: z & 0xffff }, palette, blocks } satisfies Structure;
  });

/** The structure in `bytes`: a vanilla structure file or a Sponge schematic, gzipped or not. */
export const read = (bytes: Uint8Array): Effect.Effect<Structure, StructureError> =>
  Effect.gen(function* () {
    const { root } = yield* Nbt.read(bytes).pipe(Effect.mapError((error) => StructureError.make({ message: error.message })));
    const nested = Nbt.getCompound(root, "Schematic");
    if (nested !== undefined) return yield* fromSponge(nested);
    if (root.value.has("Width")) return yield* fromSponge(root);
    return yield* fromVanilla(root);
  });

/** `structure` as a Sponge schematic, version 3, gzipped: what WorldEdit, FAWE, Axiom and schematic viewers open. */
export const write = (structure: Structure, options?: { readonly offset?: readonly [number, number, number] }): Uint8Array => {
  const { x, y, z } = structure.size;
  const used = new Map<number, number>();
  const palette: Array<readonly [string, Nbt.Value]> = [["minecraft:air", Nbt.int(0)]];
  const indices = new Map<string, number>([["minecraft:air", 0]]);
  const index = (cell: number): number => {
    const known = used.get(cell);
    if (known !== undefined) return known;
    const state = cell === 0 ? "minecraft:air" : (structure.palette[cell - 1] ?? "minecraft:air");
    let out = indices.get(state);
    if (out === undefined) {
      out = palette.length;
      indices.set(state, out);
      palette.push([state, Nbt.int(out)]);
    }
    used.set(cell, out);
    return out;
  };
  const bytes: Array<number> = [];
  for (const cell of structure.blocks) {
    let value = index(cell);
    while (value >= 0x80) {
      bytes.push((value & 0x7f) | 0x80);
      value >>>= 7;
    }
    bytes.push(value);
  }
  const [ox, oy, oz] = options?.offset ?? [0, 0, 0];
  const schematic = Nbt.compound([
    ["Version", Nbt.int(3)],
    ["DataVersion", Nbt.int(dataVersion)],
    ["Width", Nbt.short(x)],
    ["Height", Nbt.short(y)],
    ["Length", Nbt.short(z)],
    ["Offset", { type: "intArray", value: Int32Array.of(ox, oy, oz) }],
    ["Blocks", Nbt.compound([
      ["Palette", Nbt.compound(palette)],
      ["Data", { type: "byteArray", value: Int8Array.from(bytes) }],
      ["BlockEntities", { type: "list", element: "compound", value: [] }],
    ])],
  ]);
  return Nbt.gzipStored(Nbt.write(Nbt.compound([["Schematic", schematic]])));
};

/**
 * The blocks between two corners (inclusive) as a structure, read by `blockAt` (a state as Minecraft writes it, air
 * where nothing is): what a rendered world exports as a `.schem` with `write`.
 */
export const capture = (
  blockAt: (x: number, y: number, z: number) => string,
  from: { readonly x: number; readonly y: number; readonly z: number },
  to: { readonly x: number; readonly y: number; readonly z: number },
): Structure => {
  const min = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), z: Math.min(from.z, to.z) };
  const size = { x: Math.abs(to.x - from.x) + 1, y: Math.abs(to.y - from.y) + 1, z: Math.abs(to.z - from.z) + 1 };
  const palette: Array<string> = [];
  const indices = new Map<string, number>();
  const blocks = new Uint16Array(size.x * size.y * size.z);
  for (let y = 0; y < size.y; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const state = blockAt(min.x + x, min.y + y, min.z + z);
        if (state === "minecraft:air") continue;
        let index = indices.get(state);
        if (index === undefined) {
          index = palette.length + 1;
          indices.set(state, index);
          palette.push(state);
        }
        blocks[(y * size.z + z) * size.x + x] = index;
      }
    }
  }
  return { size, palette, blocks };
};
