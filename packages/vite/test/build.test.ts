import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "bun:test";
import { Array, Effect, FileSystem, Option, Path, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { buildProject, bundle } from "../src/core.ts";
import { preludes } from "../src/Config.ts";
import { manifestFile, read } from "../src/Manifest.ts";

const fixture = `${import.meta.dir}/fixture`;

const SourceMap = Schema.fromJsonString(Schema.Struct({ sources: Schema.Array(Schema.String) }));

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Digest.Digest>) =>
  Effect.runPromise(Effect.provide(effect, [NodeServices.layer, Digest.layerWebCrypto]));

describe("vite build", () => {
  it("writes each bundle as one IIFE into dist/, with minekube.json naming it", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { outDir, manifest } = yield* buildProject(fixture, { logLevel: "silent" });
      expect(outDir).toBe(path.join(fixture, "dist"));
      expect(manifest.targets).toEqual({ prod: { network: "fixture", selector: "*" } });
      // Each bundle with the platform version it was built for, the version without the build the project pins.
      expect(Array.map(manifest.bundles, ({ name, platform, version, file }) => [name, platform, version, file])).toEqual([
        ["game", "paper", "26.3", "game.js"],
        ["lobby-proxy", "velocity", "4.3.1", "lobby-proxy.js"],
      ]);
      const game = yield* fs.readFileString(path.join(outDir, "game.js"));
      // One IIFE that hands the entry's default export to the runtime, with no imports or process left.
      expect(String.startsWith("(function()")(String.trimStart(game))).toBe(true);
      expect(game).toContain("globalThis.minekubeBundle");
      expect(game).toContain("\"fixture\"");
      expect(game).not.toMatch(/^import |\brequire\(|process\.env/m);

      // What deploy uploads is checked against the hashes: a changed file is refused.
      const { sources } = yield* read(outDir);
      expect(Array.map(sources, ({ source }) => new TextEncoder().encode(source).length)).toEqual(Array.map(manifest.bundles, ({ bytes }) => bytes));
      yield* fs.writeFileString(path.join(outDir, "game.js"), `${game}\n// changed`);
      const refused = yield* Effect.flip(read(outDir));
      expect(refused.message).toContain("game.js changed since the build");
      yield* fs.remove(path.join(outDir, manifestFile));
      expect((yield* Effect.flip(read(outDir))).message).toContain("build the project first");
      yield* fs.remove(outDir, { recursive: true });
    })), 30_000);

  it("builds the same bytes from the same sources", () =>
    run(Effect.gen(function* () {
      const first = yield* bundle({ root: fixture, entry: "src/game.ts", prelude: preludes.paper });
      const second = yield* bundle({ root: fixture, entry: "src/game.ts", prelude: preludes.paper });
      expect(second).toBe(first);
    })), 30_000);

  it("writes a hidden source map beside each bundle, and the bundle's bytes and revision are the same without it", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const built = yield* buildProject(fixture, { logLevel: "silent" });
      const game = yield* fs.readFileString(path.join(built.outDir, "game.js"));
      const sha256 = Array.findFirst(built.manifest.bundles, ({ name }) => name === "game");
      // Hidden: the map is there, the bundle says nothing about it.
      expect(game).not.toContain("sourceMappingURL");
      const map = yield* fs.readFileString(path.join(built.outDir, "game.js.map")).pipe(Effect.flatMap(Schema.decodeUnknownEffect(SourceMap)));
      expect(Array.some(map.sources, String.endsWith("src/game.ts"))).toBe(true);
      // The map is no part of the manifest, so no deploy uploads it.
      expect(Array.map(built.manifest.bundles, ({ file }) => file)).toEqual(["game.js", "lobby-proxy.js"]);

      const without = yield* buildProject(fixture, { logLevel: "silent", configFile: path.join(fixture, "vite.nomap.config.ts") });
      const mapped = yield* fs.exists(path.join(without.outDir, "game.js.map"));
      expect(mapped).toBe(false);
      const bytes = yield* fs.readFileString(path.join(without.outDir, "game.js"));
      expect(bytes).toBe(game);
      expect(Option.map(Array.findFirst(without.manifest.bundles, ({ name }) => name === "game"), ({ sha256 }) => sha256)).toEqual(Option.map(sha256, ({ sha256 }) => sha256));
      yield* fs.remove(without.outDir, { recursive: true });
    })), 60_000);
});
