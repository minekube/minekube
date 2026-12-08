// The browser prepares blocks like the client: a real 26.3 client (the oracle bundle in
// `oracle/blocks.ts`) writes its own baked quads for every block state and what it makes of every
// block texture, and each is compared with what `@minekube/view` does with the same JAR. After a
// Minecraft update this test names everything that differs. Run with `bun run test:e2e`; needs the
// dev server and Java 25.
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Array, Effect, Equal, FileSystem, Layer, Path, pipe, Record, Schema, String } from "effect";
import * as BlockState from "../src/BlockState.ts";
import * as Png from "../src/Png.ts";
import * as Sprite from "../src/Sprite.ts";
import * as Model from "../src/Model.ts";
import { client, daemon } from "./client.ts";
import { loadAssets } from "./jar.ts";

// What the oracle bundle writes, a JSON object a line.
const OracleQuad = Schema.Struct({
  positions: Schema.Array(Schema.Finite),
  uvs: Schema.Array(Schema.Finite),
  direction: Schema.String,
  sprite: Schema.String,
  tintIndex: Schema.Finite,
  shade: Schema.NullOr(Schema.String),
  lightEmission: Schema.Finite,
  layer: Schema.String,
});
type OracleQuad = typeof OracleQuad.Type;
const OracleSprite = Schema.Struct({
  sprite: Schema.String,
  width: Schema.Finite,
  height: Schema.Finite,
  transparent: Schema.Boolean,
  translucent: Schema.Boolean,
  frames: Schema.Array(Schema.Finite),
  original: Schema.Finite,
  mips: Schema.Array(Schema.Finite),
});
const OracleState = Schema.Struct({
  block: Schema.String,
  properties: Schema.Record(Schema.String, Schema.String),
  parts: Schema.Array(Schema.Struct({ ambientOcclusion: Schema.Boolean, faces: Schema.Record(Schema.String, Schema.Array(OracleQuad)) })),
});


/** The client's quads for every block state and its sprites, from the oracle bundle in a fresh client. */
const oracle = Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { oracle, ready } = yield* client("Oracle", "test/oracle/blocks.ts");
  yield* fs.remove(path.join(oracle, "blocks.ndjson"), { force: true });
  yield* ready("blocks.ndjson");
  const lines = <A>(name: string, schema: Schema.Codec<A, unknown>) => {
    const decode = Schema.decodeEffect(Schema.fromJsonString(schema));
    return fs.readFileString(path.join(oracle, name)).pipe(Effect.flatMap((text) =>
      Effect.forEach(Array.filter(String.split(text, "\n"), (line) => line !== ""), (line) => decode(line), { concurrency: 1 })));
  };
  return { states: yield* lines("blocks.ndjson", OracleState), sprites: yield* lines("sprites.ndjson", OracleSprite) };
}));

/** FNV-1a over 0xAARRGGBB pixels, as the oracle hashes. */
const checksum = (image: Png.Image) => {
  let hash = 0x811c9dc5;
  for (const pixel of image.pixels) for (let shift = 0; shift < 32; shift += 8) hash = Math.imul(hash ^ ((pixel >>> shift) & 0xff), 0x01000193) >>> 0;
  return hash;
};

const close = (a: ReadonlyArray<number>, b: ArrayLike<number>, tolerance: number) =>
  a.length === b.length && Array.every(a, (value, index) => Math.abs(value - b[index]) <= tolerance);

const json = (value: unknown) => Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value).pipe(Effect.orDie);

/** Why `ours` differs from the client's quads of one side, or undefined when they match. */
const differs = (theirs: ReadonlyArray<OracleQuad>, ours: ReadonlyArray<Model.Quad>, sprites: ReadonlyMap<string, Sprite.Contents>) => Effect.gen(function* () {
  if (theirs.length !== ours.length) return `${ours.length} quads, the client has ${theirs.length}`;
  for (let index = 0; index < theirs.length; index++) {
    const t = theirs[index], o = ours[index];
    const sprite = sprites.get(o.material.sprite);
    const shade = o.shade === o.direction ? null : o.shade;
    const checks: Array<[string, boolean]> = [
      ["positions", close(t.positions, o.positions, 1e-4)],
      ["uvs", close(t.uvs, o.uvs, 1e-4)],
      ["direction", t.direction === o.direction],
      ["sprite", t.sprite === o.material.sprite],
      ["tintIndex", t.tintIndex === o.tintIndex],
      ["shade", t.shade === shade || t.shade === o.shade],
      ["lightEmission", t.lightEmission === o.lightEmission],
      ["layer", sprite === undefined || t.layer === Sprite.layer(sprite, o.uvRect, o.material.forceTranslucent)],
    ];
    const failed = Array.map(Array.filter(checks, ([, ok]) => !ok), ([name]) => name);
    if (failed.length > 0) {
      const client = yield* json(t);
      const mine = yield* json({ ...o, positions: [...o.positions], uvs: [...o.uvs] });
      return `quad ${index} differs in ${Array.join(failed, ", ")}: client ${client}, ours ${mine}`;
    }
  }
  return undefined;
});

test("every block texture and every block state come out as in the client", () =>
  Effect.runPromise(Effect.gen(function* () {
    const { states, sprites: theirSprites } = yield* oracle;
    const { assets } = yield* loadAssets;

    // Sprites: decoded pixels, frame size, transparency, animation frames and every mip level.
    const sprites = new Map<string, Sprite.Contents>();
    for (const [id, sprite] of assets.sprites) {
      const image = yield* Png.decode(sprite.png);
      sprites.set(id, Sprite.contents(id, image, sprite.mcmeta));
    }
    const spriteMismatches: Array<string> = [];
    for (const theirs of theirSprites) {
      const ours = sprites.get(theirs.sprite);
      if (ours === undefined) {
        spriteMismatches.push(`${theirs.sprite}: missing`);
        continue;
      }
      const ourFrames = ours.animation === undefined ? undefined : [...new Set(Array.map(ours.animation.frames, (frame) => frame.index))];
      const checks: Array<[string, boolean]> = [
        ["pixels", checksum(ours.image) === theirs.original],
        ["size", ours.width === theirs.width && ours.height === theirs.height],
        ["transparency", ours.transparency.transparent === theirs.transparent && ours.transparency.translucent === theirs.translucent],
        ["frames", ourFrames === undefined || Equal.equals(ourFrames, theirs.frames)],
        ...Array.map(Sprite.mipmaps(ours, 4), (level, index): [string, boolean] => [`mip ${index}`, checksum(level) === theirs.mips[index]]),
      ];
      const failed = Array.map(Array.filter(checks, ([, ok]) => !ok), ([name]) => name);
      if (failed.length > 0) spriteMismatches.push(`${theirs.sprite} (${ours.mipmapStrategy}, ${ours.image.width}x${ours.image.height}): ${Array.join(failed, ", ")}`);
    }
    yield* Effect.log(`compared ${theirSprites.length} block textures with the client, ${spriteMismatches.length} differ`);
    for (const mismatch of spriteMismatches.slice(0, 15)) yield* Effect.log(`  ${mismatch}`);
    const cache = new Map<string, Model.BakedModel>();
    const bake = (variant: BlockState.Variant) => {
      const key = `${variant.model} ${variant.x} ${variant.y} ${variant.z} ${variant.uvlock}`;
      let baked = cache.get(key);
      if (baked === undefined) cache.set(key, baked = Model.bake(Model.resolve(assets.models, variant.model), variant));
      return baked;
    };
    const mismatches: Array<string> = [];
    let compared = 0;
    for (const state of states) {
      const definition = assets.blockstates.get(state.block);
      if (definition === undefined) continue; // drawn by code (air, chests, signs' text): no block model
      compared++;
      const label = `${state.block}[${Array.join(Array.map(Record.toEntries(state.properties), ([k, v]) => `${k}=${v}`), ",")}]`;
      const parts = BlockState.parts(definition, state.properties);
      if (parts.length !== state.parts.length) {
        mismatches.push(`${label}: ${parts.length} parts, the client has ${state.parts.length}`);
        continue;
      }
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index], theirs = state.parts[index];
        // A weighted part: the client picked one variant; one of ours must match it.
        const reasons: Array<string | undefined> = [];
        for (const variant of part) {
          const baked = bake(variant);
          let reason: string | undefined;
          if (baked.ambientOcclusion !== theirs.ambientOcclusion) reason = "ambient occlusion differs";
          else {
            for (const side of ["none", ...Model.directions]) {
              const why = yield* differs(theirs.faces[side] ?? [], Array.filter(baked.quads, (quad) => (quad.cullface ?? "none") === side), sprites);
              if (why !== undefined) {
                reason = `${side}: ${why}`;
                break;
              }
            }
          }
          reasons.push(reason);
        }
        if (!reasons.includes(undefined)) mismatches.push(`${label} part ${index} (${Array.join(Array.map(part, (v) => v.model), " | ")}): ${reasons[0]}`);
      }
    }
    yield* Effect.log(`compared ${compared} of ${states.length} block states with the client, ${mismatches.length} differ`);
    const kinds = new Map<string, number>();
    for (const mismatch of mismatches) {
      const kind = pipe(mismatch, String.replace(/^[a-z_]+\[[^\]]*\] /, ""), String.replace(/: client .*$/, ""), String.replace(/\(.*?\)/, ""));
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    for (const [kind, count] of [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 15)) yield* Effect.log(`${count}x ${kind}`);
    expect(spriteMismatches.slice(0, 20)).toEqual([]);
    expect(mismatches.slice(0, 20)).toEqual([]);
    expect(theirSprites.length).toBeGreaterThan(1000);
    expect(compared).toBeGreaterThan(20_000);
  }).pipe(Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 360_000);
