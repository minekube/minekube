import { BunServices } from "@effect/platform-bun";
import { SdkPackage } from "@minekube/network/Instances";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Path, Schema } from "effect";
import { checkoutVersions } from "./installation.ts";

const root = new URL("../..", import.meta.url).pathname;

/** The release an SDK package's package.json is. */
const release = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs.readFileString(path.join(root, "packages/sdk", name, "package.json"));
    const { version, minekube } = yield* Schema.decodeEffect(SdkPackage)(text);
    return { version, platform: minekube.platform };
  });

describe("the platform versions the SDK packages pin", () => {
  test("are the ones the runtimes build against: one source, the Gradle properties", () =>
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is an entry point.
    Effect.runPromise(Effect.gen(function* () {
      const versions = yield* checkoutVersions(root);
      expect((yield* release("paper")).platform).toEqual({ version: versions.paper.version, build: Number(versions.paper.build) });
      expect((yield* release("minestom")).platform).toEqual({ version: versions.minestom });
      expect((yield* release("velocity")).platform).toEqual({ version: versions.velocity.version, build: Number(versions.velocity.build) });
    }).pipe(Effect.provide(BunServices.layer))));

  test("share one version, the release's", () =>
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is an entry point.
    Effect.runPromise(Effect.gen(function* () {
      const versions = yield* Effect.all([release("paper"), release("minestom"), release("velocity")], { concurrency: 1 });
      expect(new Set(Array.map(versions, ({ version }) => version)).size).toBe(1);
    }).pipe(Effect.provide(BunServices.layer))));
});
