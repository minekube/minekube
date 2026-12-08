import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Console, Effect, FileSystem, Option, type Path, Schema, type Scope, String } from "effect";
import { Digest } from "effect/crypto";
import { describeProfile, Fetched, fetchInto } from "./profile.ts";

const bundle = "function hotLoop(n) {\n  for (let i = 0; i < n; i++) work(i);\n}\n";
const map = `{"version":3,"sources":["../../src/game.ts"],"names":["hotLoop"],"mappings":"SASAA"}`;
const revisionOf = (source: string) => Effect.map(Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode(source))), String.slice(0, 8));

const cpuprofile = (revision: string) =>
  Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 }, hitCount: 0, children: [2] },
      { id: 2, callFrame: { functionName: "hotLoop", scriptId: "1", url: "game.js", lineNumber: 0, columnNumber: 9 }, hitCount: 3, children: [] },
    ],
    startTime: 0,
    endTime: 30000,
    samples: [2, 2, 2],
    timeDeltas: [0, 10, 10],
    minekube: { periodMillis: 10, bundles: { game: revision } },
  }));

/** What the command prints, as lines. */
const printed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const console_: Console.Console = Object.assign(Object.create(console), {
      log: (...args: ReadonlyArray<unknown>) => void lines.push(Array.join(Array.map(args, (arg) => (typeof arg === "string" ? arg : "")), " ")),
    });
    yield* Effect.provideService(effect, Console.Console, console_);
    return lines;
  });

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Digest.Digest | Path.Path | Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide([BunServices.layer, Digest.layerWebCrypto])));

describe("mk profile fetch", () => {
  test("downloads the files, maps the sampler's frames to the sources and names the hottest functions", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${root}/.minekube/dev`, { recursive: true });
      yield* fs.writeFileString(`${root}/.minekube/dev/game.js`, bundle);
      yield* fs.writeFileString(`${root}/.minekube/dev/game.js.map`, map);
      const revision = yield* revisionOf(bundle);
      const contents: Record<string, Uint8Array> = {
        "recording.jfr": new TextEncoder().encode("FLR\u0000"),
        "js.cpuprofile": new TextEncoder().encode(cpuprofile(revision)),
      };
      const fetched = yield* fetchInto(
        { id: "20260101-120000", directory: "/daemon/profiles/20260101-120000", files: [{ name: "recording.jfr", bytes: 4 }, { name: "js.cpuprofile", bytes: 10 }], bundles: { game: revision } },
        { file: (name) => Effect.succeed(contents[name] ?? new Uint8Array()), out: Option.some(`${root}/out`), root },
      );
      expect(fetched.directory).toBe(`${root}/out`);
      expect(Array.map(fetched.files, ({ name }) => name)).toEqual(["recording.jfr", "js.cpuprofile", "js.mapped.cpuprofile"]);
      expect(fetched.unmapped).toEqual([]);
      expect(fetched.hottest).toEqual([{ name: "hotLoop", where: "src/game.ts:10", samples: 3, share: 1 }]);
      const mapped = yield* fs.readFileString(`${root}/out/js.mapped.cpuprofile`);
      expect(mapped).toContain(`file://${root}/src/game.ts`);
      const recording = yield* fs.readFileString(`${root}/out/recording.jfr`);
      expect(recording).toBe("FLR\u0000");

      const lines = yield* printed(describeProfile(fetched, false));
      expect(lines[0]).toBe(`Profile 20260101-120000, saved in ${root}/out:`);
      expect(Array.some(lines, String.includes("100.0%  hotLoop  src/game.ts:10"))).toBe(true);
      expect(Array.some(lines, String.includes("jfr print"))).toBe(true);

      const json = yield* printed(describeProfile(fetched, true));
      const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(Fetched))(json[0] ?? "");
      expect(decoded.id).toBe("20260101-120000");
      expect(decoded.bundles).toEqual({ game: revision });
    })));

  test("says why a profile of another revision keeps the generated code's names", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${root}/.minekube/dev`, { recursive: true });
      yield* fs.writeFileString(`${root}/.minekube/dev/game.js`, `${bundle}// changed\n`);
      yield* fs.writeFileString(`${root}/.minekube/dev/game.js.map`, map);
      const fetched = yield* fetchInto(
        { id: "20260101-120001", directory: "/daemon/profiles/20260101-120001", files: [{ name: "js.cpuprofile", bytes: 10 }], bundles: { game: "00000000" } },
        { file: () => Effect.succeed(new TextEncoder().encode(cpuprofile("00000000"))), out: Option.some(`${root}/out`), root },
      );
      expect(fetched.unmapped[0]?.reason).toContain("its frames are of revision 00000000");
      const lines = yield* printed(describeProfile(fetched, false));
      expect(Array.some(lines, String.includes("Not mapped to the sources, game"))).toBe(true);
    })));
});
