import { describe, expect, test } from "bun:test";
import { Array, Effect, Schedule } from "effect";
import { hasJar, loadAssets } from "../test/jar.ts";
import * as Entities from "./Entities.ts";
import * as World from "./World.ts";

/** A model of `parts` parts in a chain, each with one face. */
const model = (parts: number, parent = (index: number) => index - 1): World.Model => ({
  parts: Array.makeBy(parts, (index) => ({ parent: parent(index), pose: [0, 0, 0, 0, 0, 0, 1, 1, 1], faces: new Uint8Array(92) })),
});
const identity4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const identity3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const submit = (model: number, extra: Partial<World.Submit> = {}): World.Submit => ({
  model, renderType: 0, pose: identity4, normal: identity3, light: 0xf000f0, overlay: -1, tint: -1, poses: [], hidden: [], skipped: [], ...extra,
});
const entity = (id: string, x: number, submits: ReadonlyArray<World.Submit>): World.Entity => ({ id, position: [x, 64, 0], submits });
const renderType: World.RenderType = {
  name: "entity_cutout", texture: "minecraft:textures/entity/pig/pig_temperate.png", shader: "minecraft:core/entity", defines: { ALPHA_CUTOUT: "0.1" }, flags: ["PER_FACE_LIGHTING"],
  cull: false, blend: null, depthTest: "GREATER_THAN_OR_EQUAL", depthWrite: true, depthBias: [0, 0], lightmap: true, overlay: true, layering: identity4,
};

/** Entities fed `frames` on a clock that shows client time `at`, once its textures are read. */
const play = (frames: ReadonlyArray<World.Frame>, at: number) =>
  Effect.gen(function* () {
    const { assets } = yield* loadAssets;
    const entities = yield* Entities.make(assets, { note: () => {}, at: () => at });
    for (const frame of frames) entities.apply(frame);
    yield* Effect.sync(() => entities.stats().loading).pipe(Effect.repeat({ while: (loading) => loading > 0, schedule: Schedule.spaced("10 millis") }));
    return entities.batches([0, 64, 0]);
  }).pipe(Effect.scoped);

const hello = World.Hello.make({ version: "26.3", dimension: "minecraft:overworld", minY: -64, height: 384 });

describe.skipIf(!hasJar)("Entities", () => {
  test("draws what a stream defined and leaves out what it did not", () =>
    Effect.runPromise(Effect.gen(function* () {
      const batches = yield* play([
        hello,
        World.Models.make({ models: [model(2)], renderTypes: [renderType] }),
        // A publisher that went on from an older state names model 5 and render type 3, or parts model 0 lacks.
        World.Entities.make({ time: 0, entities: [entity("e1", 0, [submit(0), submit(5)]), entity("e2", 1, [submit(0, { renderType: 3 })]), entity("e3", 2, [submit(0, { poses: [[7, 0, 0, 0, 0, 0, 0, 1, 1, 1]] })])], removed: [] }),
        World.Entities.make({ time: 50, entities: [entity("e1", 1, [submit(0), submit(5)])], removed: [] }),
      ], 25);
      expect(Array.map(batches, (batch) => batch.quads)).toEqual([2]);
    })));

  test("draws items and block models from their meshes, and leaves out meshes it never got", () =>
    Effect.runPromise(Effect.gen(function* () {
      const quads = new Uint8Array(new Float32Array(Array.replicate(0.5, 2 * 23)).buffer);
      const mesh: World.Mesh = { groups: [{ renderType: 0, sprite: "minecraft:item/apple", tintIndex: -1, emission: 0, faces: quads }] };
      const meshSubmit = (number: number): World.MeshSubmit => ({ mesh: number, pose: identity4, normal: identity3, light: 0xf000f0, overlay: -1, tint: -1, tints: [] });
      const batches = yield* play([
        hello,
        World.Models.make({ models: [], renderTypes: [renderType], meshes: [mesh] }),
        World.Entities.make({ time: 0, entities: [{ ...entity("e1", 0, []), meshes: [meshSubmit(0), meshSubmit(4)] }], removed: [] }),
      ], 0);
      expect(Array.map(batches, (batch) => [batch.texture, batch.quads])).toEqual([["minecraft:item/apple", 2]]);
    })));

  test("draws what other features wrote, and leaves out geometry it cannot read", () =>
    Effect.runPromise(Effect.gen(function* () {
      const vertices = (count: number) => new Uint8Array(count * 44);
      const batches = yield* play([
        hello,
        World.Models.make({ models: [], renderTypes: [renderType] }),
        World.Entities.make({
          time: 0,
          entities: [{
            ...entity("e1", 0, []),
            geometry: [{ renderType: 0, vertices: vertices(8) }, { renderType: 2, vertices: vertices(4) }, { renderType: 0, vertices: new Uint8Array(50) }],
          }],
          removed: [],
        }),
      ], 0);
      expect(Array.map(batches, (batch) => batch.quads)).toEqual([2]);
    })));

  test("sorts the quads of render types the client sorts, far from the eye first", () =>
    Effect.runPromise(Effect.gen(function* () {
      // Two quads in one draw: the near one (x 1) written first.
      const vertices = new Uint8Array(8 * 44);
      const bytes = new DataView(vertices.buffer);
      for (let corner = 0; corner < 8; corner++) bytes.setFloat32(corner * 44, corner < 4 ? 1 : 5, true);
      const batches = yield* play([
        hello,
        World.Models.make({ models: [], renderTypes: [{ ...renderType, sort: true }] }),
        World.Entities.make({ time: 0, entities: [{ ...entity("e1", 0, []), geometry: [{ renderType: 0, vertices }] }], removed: [] }),
      ], 0);
      const drawn = new DataView(batches[0].vertices.buffer, batches[0].vertices.byteOffset);
      expect([drawn.getFloat32(0, true), drawn.getFloat32(4 * Entities.stride, true)]).toEqual([5, 1]);
    })));

  test("leaves out a model whose parts come before their parents, keeping the numbers of the rest", () =>
    Effect.runPromise(Effect.gen(function* () {
      const batches = yield* play([
        hello,
        World.Models.make({ models: [model(2, (index) => index + 1), model(3)], renderTypes: [renderType] }),
        World.Entities.make({ time: 0, entities: [entity("e1", 0, [submit(0)]), entity("e2", 1, [submit(1)])], removed: [] }),
      ], 0);
      expect(Array.map(batches, (batch) => batch.quads)).toEqual([3]);
    })));
});
