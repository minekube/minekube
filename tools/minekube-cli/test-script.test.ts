/**
 * `bun run test` names the CLI's test files one by one (the e2e ones run apart): a test file it leaves out would never
 * run in CI, however green it is on its own.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Array, Effect, FileSystem, Path, Schema, String } from "effect";

const Scripts = Schema.fromJsonString(Schema.Struct({ scripts: Schema.Struct({ test: Schema.String }) }));

test("bun run test runs every test file of the CLI", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(import.meta.dirname, "../..");
    const { scripts } = yield* fs.readFileString(path.join(root, "package.json")).pipe(Effect.flatMap(Schema.decodeEffect(Scripts)));
    const files = yield* fs.readDirectory(import.meta.dirname);
    const tests = Array.filter(files, String.endsWith(".test.ts"));
    const missing = Array.filter(tests, (file) => !String.includes(`./tools/minekube-cli/${file}`)(scripts.test));
    expect(missing).toEqual([]);
    expect(tests.length).toBeGreaterThan(10);
  }).pipe(Effect.provide(BunServices.layer))));
