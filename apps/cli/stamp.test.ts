/**
 * A release's default API, one value for both: the CLI's manifest names it, and the `@minekube/alchemy` tarball it
 * packs carries the same in its package.json, which the stacks read as their default when they name none.
 */
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Option, Path, Schema, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { BunServices } from "@effect/platform-bun";
import { releasedApi } from "@minekube/alchemy/ReleasedApi";
import { apiUrl } from "./apis.ts";
import { stampApi } from "./stamp.ts";

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(BunServices.layer)));

describe("the API a release is made for", () => {
  test("the stacks' default is the API the CLI's manifest names", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const work = yield* fs.makeTempDirectoryScoped({ prefix: "mk-stamp-" });
      const tarball = path.join(work, "minekube-alchemy.tgz");
      // Packed as release.ts packs it, then given the API as release.ts gives the manifest its api.
      const packed = yield* spawner.exitCode(ChildProcess.make(process.execPath, ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", tarball], {
        cwd: path.resolve(import.meta.dirname, "../../packages/sdk/alchemy"), stdin: "ignore", stdout: "ignore", stderr: "inherit",
      }));
      expect(Number(packed)).toBe(0);
      const manifestApi = apiUrl("https://api.example.com/");
      yield* stampApi({ tarball, api: Option.getOrElse(manifestApi, () => "") });
      const extracted = path.join(work, "out");
      yield* fs.makeDirectory(extracted);
      yield* spawner.exitCode(ChildProcess.make("tar", ["-xzf", tarball, "-C", extracted]));
      const packageJson = yield* fs.readFileString(path.join(extracted, "package/package.json")).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))));
      expect(releasedApi(packageJson)).toEqual(manifestApi);
      expect(manifestApi).toEqual(Option.some("https://api.example.com"));
      // The package's code is all still there.
      const kept = yield* fs.exists(path.join(extracted, "package/src/ReleasedApi.ts"));
      expect(kept).toBe(true);
    })), 60_000);

  test("a checkout's package names none, so it defaults to the local API, as mk does there", () => {
    expect(releasedApi({ name: "@minekube/alchemy" })).toEqual(Option.none());
  });
});
