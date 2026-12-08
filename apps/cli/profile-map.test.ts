import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Option, type Path, Schema, type Scope, String } from "effect";
import { Digest } from "effect/crypto";
import { type CpuProfile, CpuProfileJson, hottest, mapProfile } from "./profile-map.ts";

/** A bundle of two lines, whose first function the map says is `hotLoop` of `src/game.ts` line 10, and its second a line of `src/loop.ts`. */
const bundle = "function hotLoop(n) {\n  for (let i = 0; i < n; i++) work(i);\n}\n";
// Each segment is the generated column, the source, its line and column (each relative to the one before) and the name:
// line 1, column 9 -> source 0, line 9 (0-based), column 0, name 0; line 2, column 2 -> source 1, line 3, column 2.
const map = `{"version":3,"sources":["../../src/game.ts","../../src/loop.ts"],"names":["hotLoop"],"mappings":"SASAA;ECNE"}`;

const revisionOf = (source: string) => Effect.map(Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode(source))), String.slice(0, 8));

const profileOf = (revision: string): CpuProfile => ({
  nodes: [
    { id: 1, callFrame: { functionName: "(root)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 }, hitCount: 0, children: [2] },
    { id: 2, callFrame: { functionName: "hotLoop", scriptId: "1", url: "game.js", lineNumber: 0, columnNumber: 9 }, hitCount: 7, children: [3, 4] },
    { id: 3, callFrame: { functionName: "(anonymous)", scriptId: "1", url: "game.js", lineNumber: 1, columnNumber: 2 }, hitCount: 2, children: [] },
    { id: 4, callFrame: { functionName: "parseInt", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 }, hitCount: 1, children: [] },
  ],
  startTime: 1000,
  endTime: 11000,
  samples: [2, 2, 3],
  timeDeltas: [0, 10, 10],
  minekube: { periodMillis: 10, bundles: { game: revision } },
});

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Digest.Digest | Path.Path | Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide([BunServices.layer, Digest.layerWebCrypto])));

const project = (revisionOfBuild: string | undefined, withMap = true) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${root}/.minekube/dev`, { recursive: true });
    yield* fs.writeFileString(`${root}/.minekube/dev/game.js`, revisionOfBuild === undefined ? bundle : `${bundle}// ${revisionOfBuild}\n`);
    if (withMap) yield* fs.writeFileString(`${root}/.minekube/dev/game.js.map`, map);
    return root;
  });

describe("mapping a profile to the sources", () => {
  test("names each frame by the TypeScript the build's map says, and what ran in the engine stays as it is", () =>
    run(Effect.gen(function* () {
      const revision = yield* revisionOf(bundle);
      const root = yield* project(undefined);
      const { profile, unmapped } = yield* mapProfile(profileOf(revision), root);
      expect(unmapped).toEqual([]);
      const [, hot, anonymous, native] = profile.nodes;
      expect(hot?.callFrame).toEqual({ functionName: "hotLoop", scriptId: "1", url: `file://${root}/src/game.ts`, lineNumber: 9, columnNumber: 0 });
      // An anonymous function keeps no name the source has not: its place is the TypeScript line.
      expect(anonymous?.callFrame.url).toBe(`file://${root}/src/loop.ts`);
      expect(anonymous?.callFrame.lineNumber).toBe(3);
      expect(native?.callFrame.functionName).toBe("parseInt");
      expect(native?.callFrame.url).toBe("");
      const { total, hottest: top } = hottest({ profile, root, limit: 5 });
      expect(total).toBe(10);
      expect(Array.map(top, ({ name, where, samples }) => [name, where, samples])).toEqual([["hotLoop", "src/game.ts:10", 7], ["(anonymous)", "src/loop.ts:4", 2], ["parseInt", null, 1]]);
    })));

  test("maps the frames of each revision with its own, and the revisions a swap replaced stay as they are, named", () =>
    run(Effect.gen(function* () {
      const current = yield* revisionOf(bundle);
      const root = yield* project(undefined);
      const base = profileOf(current);
      // Two scripts of one file: the old revision's frames (script 7) and the running one's (script 1).
      const old: CpuProfile = {
        ...base,
        nodes: [
          ...base.nodes,
          { id: 5, callFrame: { functionName: "hotLoop", scriptId: "7", url: "game.js", lineNumber: 0, columnNumber: 9 }, hitCount: 4, children: [] },
        ],
        minekube: { ...base.minekube, scripts: { "1": { bundle: "game", revision: current }, "7": { bundle: "game", revision: "00000000" } } },
      };
      const { profile, unmapped } = yield* mapProfile(old, root);
      expect(profile.nodes[1]?.callFrame.url).toBe(`file://${root}/src/game.ts`);
      const stale = profile.nodes[4];
      expect(stale?.callFrame.url).toBe("game.js");
      expect(stale?.callFrame.lineNumber).toBe(0);
      expect(Array.map(unmapped, ({ bundle: name, revision }) => `${name}@${revision}`)).toEqual(["game@00000000"]);
      expect(unmapped[0]?.reason).toContain("its frames are of revision 00000000");
    })));

  test("never maps frames of one revision with the map of another", () =>
    run(Effect.gen(function* () {
      const root = yield* project(undefined);
      const { profile, unmapped } = yield* mapProfile(profileOf("00000000"), root);
      expect(profile.nodes[1]?.callFrame.url).toBe("game.js");
      expect(unmapped.length).toBe(1);
      expect(unmapped[0]?.reason).toContain("its frames are of revision 00000000, the project's build is not");
    })));

  test("says when the project has no map, or no build of the bundle", () =>
    run(Effect.gen(function* () {
      const revision = yield* revisionOf(bundle);
      const without = yield* project(undefined, false);
      const first = yield* mapProfile(profileOf(revision), without);
      expect(first.unmapped[0]?.reason).toContain(".minekube/dev/game.js.map is missing");
      const fs = yield* FileSystem.FileSystem;
      const empty = yield* fs.makeTempDirectoryScoped();
      const second = yield* mapProfile(profileOf(revision), empty);
      expect(second.unmapped[0]?.reason).toContain("the project has no build of game here");
    })));

  test("reads and writes the runtime's profile as it is", () =>
    run(Effect.gen(function* () {
      const text = yield* Schema.encodeEffect(CpuProfileJson)(profileOf("abc12345"));
      const back = yield* Schema.decodeEffect(CpuProfileJson)(text);
      expect(Option.isSome(Array.head(back.nodes))).toBe(true);
      expect(back.minekube.bundles).toEqual({ game: "abc12345" });
    })));
});
