import { describe, expect, test } from "bun:test";
import { Array, Effect, Record } from "effect";
import { hasJar, loadAssets } from "../test/jar.ts";
import * as BlockState from "./BlockState.ts";
import * as Model from "./Model.ts";
import { present } from "../test/present.ts";

// Read once, and only when the JAR is there.
const load = Effect.runSync(Effect.cached(loadAssets));

describe.skipIf(!hasJar)("assets from the 26.3 client JAR", () => {
  test("are read from one download", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { assets, requests } = yield* load;
      expect(assets.blockstates.size).toBeGreaterThan(1000);
      expect(assets.models.size).toBeGreaterThan(2000);
      expect(assets.sprites.has("block/stone")).toBe(true);
      expect(assets.sprites.has("entity/bell/bell_body")).toBe(true);
      expect(assets.sprites.get("block/water_still")?.mcmeta?.animation?.frametime).toBe(2);
      expect([...assets.colormaps.keys()].sort()).toEqual(["dry_foliage", "foliage", "grass"]);
      expect(requests).toBe(1);
    })));

  test("sends only headers a browser allows without asking Mojang first (no CORS preflight)", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { headers } = yield* load;
      // What Bun adds on its own (a browser sets these itself).
      const allowed = new Set(["accept", "accept-encoding", "connection", "host", "user-agent"]);
      expect(Array.filter(headers, (name) => !allowed.has(name))).toEqual([]);
    })));

  test("every model of every blockstate bakes, and every face finds its sprite", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { assets } = yield* load;
      const missing = new Set<string>();
      let quads = 0;
      for (const [block, definition] of assets.blockstates) {
        const parts = [...(definition.variants === undefined ? [] : Record.values(definition.variants)), ...Array.map(definition.multipart ?? [], (entry) => entry.apply)];
        for (const json of parts) for (const raw of Array.ensure(json)) {
          const variant = BlockState.parts({ variants: { "": raw } }, {})[0][0];
          const baked = Model.bake(Model.resolve(assets.models, variant.model), variant);
          for (const quad of baked.quads) {
            quads++;
            expect(quad.positions.every(Number.isFinite)).toBe(true);
            if (!assets.sprites.has(quad.material.sprite)) missing.add(`${block}: ${quad.material.sprite}`);
          }
        }
      }
      expect([...missing]).toEqual([]);
      expect(quads).toBeGreaterThan(10_000);
    })));

  test("a full block has six faces, each culled by the neighbour it faces", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { assets } = yield* load;
      const [stone] = BlockState.parts(present(assets.blockstates.get("stone"), "stone"), {});
      const baked = Model.bake(Model.resolve(assets.models, stone[0].model), stone[0]);
      expect(Array.map(baked.quads, (q) => [q.direction, q.cullface, q.material.sprite])).toEqual(
        Array.map(Model.directions, (d) => [d, d, "block/stone"]),
      );
      expect(baked.ambientOcclusion).toBe(true);
      for (const quad of baked.quads) expect([...quad.uvs]).toEqual([0, 0, 0, 1, 1, 1, 1, 0]);
    })));

  test("multipart picks parts by condition, with | and !", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { assets } = yield* load;
      const fence = present(assets.blockstates.get("oak_fence"), "oak_fence");
      const models = (properties: BlockState.Properties) => Array.map(BlockState.parts(fence, properties), (part) => [part[0].model, part[0].y]);
      expect(models({ north: "false", east: "false", south: "false", west: "false", waterlogged: "false" })).toEqual([["block/oak_fence_post", 0]]);
      expect(models({ north: "true", east: "true", south: "false", west: "false", waterlogged: "false" })).toEqual([
        ["block/oak_fence_post", 0], ["block/oak_fence_side", 0], ["block/oak_fence_side", 1],
      ]);
    })));
});
