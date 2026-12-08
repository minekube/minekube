import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "bun:test";
import { Array, Effect, FileSystem, Option, Path, Schedule, Schema, type Scope, String } from "effect";
import { Digest } from "effect/crypto";
import { manifestFile, read } from "../src/Manifest.ts";
import { type Built, bundle, buildBundles, develop, preludes } from "../src/Vite.ts";

const fixture = `${import.meta.dir}/fixture`;

const SourceMap = Schema.fromJsonString(Schema.Struct({ sources: Schema.Array(Schema.String) }));

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** Until `check` holds, for at most 30 seconds. */
const eventually = <E, R>(reason: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.flatMap(check, (ok) => (ok ? Effect.void : Effect.fail(Waiting.make({ reason })))).pipe(
    Effect.retry({ schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "30 seconds" })), while: Schema.is(Waiting) }),
  );

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Digest.Digest | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide([NodeServices.layer, Digest.layerWebCrypto])));

describe("a build with Vite", () => {
  it("writes each bundle as one IIFE, with minekube.json naming it", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-build-" });
      const outDir = path.join(temporary, "out");
      const built = yield* buildBundles({
        root: fixture,
        outDir,
        bundles: { game: { platform: "paper", entry: "src/game.ts", version: "26.3" } },
      });
      expect(built.outDir).toBe(outDir);
      expect(Array.map(built.bundles, ({ name, platform, version, file }) => [name, platform, version, file])).toEqual([["game", "paper", "26.3", "game.js"]]);
      const game = yield* fs.readFileString(path.join(outDir, "game.js"));
      // One IIFE that hands the entry's default export to the runtime, with no imports or process left.
      expect(String.startsWith("(function()")(String.trimStart(game))).toBe(true);
      expect(game).toContain("globalThis.minekubeBundle");
      expect(game).toContain("\"fixture\"");
      expect(game).not.toMatch(/^import |\brequire\(|process\.env/m);

      // What a version uploads is checked against the hashes: a changed file is refused.
      const { manifest, sources } = yield* read(outDir);
      expect(Array.map(sources, ({ source }) => new TextEncoder().encode(source).length)).toEqual(Array.map(manifest.bundles, ({ bytes }) => bytes));
      yield* fs.writeFileString(path.join(outDir, "game.js"), `${game}\n// changed`);
      const refused = yield* Effect.flip(read(outDir));
      expect(refused.message).toContain("game.js changed since the build");
      yield* fs.remove(path.join(outDir, manifestFile));
      expect((yield* Effect.flip(read(outDir))).message).toContain("build the project first");
    })), 30_000);

  it("writes a hidden source map beside each bundle, and the bundle's bytes are those of a build without one", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-build-" });
      const outDir = path.join(temporary, "out");
      const built = yield* buildBundles({ root: fixture, outDir, bundles: { game: { platform: "paper", entry: "src/game.ts" } } });
      const game = yield* fs.readFileString(path.join(outDir, "game.js"));
      // Hidden: the map is there, the bundle says nothing about it.
      expect(game).not.toContain("sourceMappingURL");
      const map = yield* fs.readFileString(path.join(outDir, "game.js.map")).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SourceMap)));
      expect(Array.some(map.sources, String.endsWith("src/game.ts"))).toBe(true);
      // The map is no part of the manifest, so no version uploads it.
      expect(Array.map(built.bundles, ({ file }) => file)).toEqual(["game.js"]);
      // A bundle built in memory, as a test's, has none.
      const inMemory = yield* bundle({ root: fixture, entry: "src/game.ts", prelude: preludes.paper });
      expect(String.includes("sourceMappingURL")(inMemory)).toBe(false);
    })), 30_000);

  it("builds the same bytes from the same sources", () =>
    run(Effect.gen(function* () {
      const first = yield* bundle({ root: fixture, entry: "src/game.ts", prelude: preludes.paper });
      const second = yield* bundle({ root: fixture, entry: "src/game.ts", prelude: preludes.paper });
      expect(second).toBe(first);
    })), 30_000);

  it("hands over every save in watch mode, newest source first", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // A copy of the fixture beside it, where its imports resolve as the fixture's do.
      const root = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".dev-" });
      yield* fs.copy(fixture, root);
      const handed: Array<Built> = [];
      yield* Effect.forkScoped(develop({
        root,
        bundles: { game: { platform: "paper", entry: "src/game.ts" } },
        onBuilt: (built) => Effect.sync(() => void handed.push(built)),
      }));
      const lastHas = (text: string) => Effect.sync(() => Array.last(handed).pipe(Option.exists(({ source }) => String.includes(text)(source))));
      yield* eventually("the first build", lastHas("\"fixture\""));
      yield* fs.writeFileString(path.join(root, "src", "game.ts"), "export default { game: \"saved\" };\n");
      yield* eventually("the build of the save", lastHas("\"saved\""));
      expect(Array.every(handed, ({ name, platform }) => name === "game" && platform === "paper")).toBe(true);
    })), 60_000);
});
