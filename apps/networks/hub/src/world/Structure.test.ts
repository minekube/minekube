import { describe, expect, it } from "bun:test";
import { Array, Effect } from "effect";
import * as Nbt from "./Nbt.ts";
import * as Structure from "./Structure.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSync(effect);

const sample: Structure.Structure = {
  size: { x: 3, y: 2, z: 2 },
  palette: ["minecraft:stone", "minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]"],
  blocks: Uint16Array.of(1, 0, 2, 1, 1, 1, 0, 0, 2, 0, 0, 0),
};

/** The states of a structure, cell by cell, so two with different palettes compare; air written or left out alike. */
const states = (structure: Structure.Structure) =>
  globalThis.Array.from(structure.blocks, (cell) => {
    const state = cell === 0 ? "minecraft:air" : (structure.palette[cell - 1] ?? "minecraft:air");
    return state === "minecraft:air" ? "air" : state;
  });

describe("structures", () => {
  it("write a Sponge schematic that reads back to the same blocks", () => {
    const bytes = Structure.write(sample);
    expect(bytes[0]).toBe(0x1f);
    const back = run(Structure.read(bytes));
    expect(back.size).toEqual(sample.size);
    expect(states(back)).toEqual(states(sample));
  });

  it("read a vanilla structure file, without its structure voids", () => {
    const pos = (x: number, y: number, z: number): Nbt.Value => ({ type: "list", element: "int", value: [Nbt.int(x), Nbt.int(y), Nbt.int(z)] });
    const block = (state: number, x: number, y: number, z: number): Nbt.Value => Nbt.compound([["state", Nbt.int(state)], ["pos", pos(x, y, z)]]);
    const state = (name: string, properties?: ReadonlyArray<readonly [string, string]>): Nbt.Value =>
      Nbt.compound([["Name", Nbt.string(name)], ...(properties === undefined ? [] : [["Properties", Nbt.compound(Array.map(properties, ([k, v]) => [k, Nbt.string(v)] as const))] as const])]);
    const root = Nbt.compound([
      ["DataVersion", Nbt.int(Structure.dataVersion)],
      ["size", pos(2, 1, 1)],
      ["palette", { type: "list", element: "compound", value: [state("minecraft:lantern", [["hanging", "true"]]), state("minecraft:structure_void")] }],
      ["blocks", { type: "list", element: "compound", value: [block(0, 0, 0, 0), block(1, 1, 0, 0)] }],
    ]);
    const back = run(Structure.read(Nbt.gzipStored(Nbt.write(root))));
    expect(back.size).toEqual({ x: 2, y: 1, z: 1 });
    expect(states(back)).toEqual(["minecraft:lantern[hanging=true]", "air"]);
  });

  it("capture blocks between two corners", () => {
    const captured = Structure.capture((x, y, z) => (y === 0 && x === z ? "minecraft:stone" : "minecraft:air"), { x: 2, y: 1, z: 2 }, { x: 0, y: 0, z: 0 });
    expect(captured.size).toEqual({ x: 3, y: 2, z: 3 });
    expect(captured.palette).toEqual(["minecraft:stone"]);
    expect(Array.filter(states(captured), (s) => s !== "air")).toHaveLength(3);
  });

  it("fail on bytes that are no NBT", () => {
    const failed = Effect.runSync(Effect.flip(Structure.read(Uint8Array.of(1, 2, 3))));
    expect(failed._tag).toBe("StructureError");
  });
});
