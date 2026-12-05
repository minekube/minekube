import { describe, expect, test } from "bun:test";
import * as Atlas from "./Atlas.ts";
import type * as Fluid from "./Fluid.ts";
import * as Mesh from "./Mesh.ts";

/** A flat translucent quad at height `y`, in the order the client writes corners. */
const quad = (y: number): Fluid.Quad => ({
  layer: "TRANSLUCENT", sprite: "missingno", color: -1, light: 0xf000f0,
  positions: [0, y, 0, 0, y, 1, 1, y, 1, 1, y, 0], uvs: [0, 0, 0, 1, 1, 1, 1, 0],
});

describe("Mesh", () => {
  test("sorts translucent quads the farthest from the eye first, equally far ones as written", () => {
    const { TRANSLUCENT: mesh } = Mesh.build(Atlas.stitch([]), [], [quad(1), quad(5), quad(3), quad(3)]);
    const first = (indices: Uint32Array) => Array.from({ length: indices.length / 6 }, (_, at) => indices[at * 6]! / 4);
    expect(first(Mesh.sorted(mesh, [0.5, 0, 0.5]))).toEqual([1, 2, 3, 0]);
    expect(first(Mesh.sorted(mesh, [0.5, 6, 0.5]))).toEqual([0, 2, 3, 1]);
  });
});
