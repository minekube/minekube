/**
 * What `mk types` generates from: a Paper build's jars as Paperclip sets them up, here with a stand-in for Java that
 * writes what Paperclip writes, or stops halfway.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Path, type Scope } from "effect";
import { paperJars } from "./types.ts";

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)));

/** A `java` that writes the patched server and one library into its working directory, then exits with `code`. */
const fakeJava = Effect.fn("fakeJava")(function* (directory: string, code: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const java = path.join(directory, `java-${code}`);
  yield* fs.writeFileString(java, `#!/bin/sh
mkdir -p versions/1.21.8 libraries/com/example
echo server > versions/1.21.8/paper-1.21.8.jar
[ ${code} -eq 0 ] && echo library > libraries/com/example/library.jar
exit ${code}
`);
  yield* fs.chmod(java, 0o755);
  return java;
});

describe("Paper's jars for the types", () => {
  test("come only from a Paperclip run that finished, and stay for the next", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* fs.makeTempDirectoryScoped();
      const directory = path.join(scratch, "paper-1.21.8-1");
      const failing = yield* fakeJava(scratch, 1);
      const failed = yield* Effect.result(paperJars(failing, "paper.jar", directory));
      expect(failed._tag).toBe("Failure");
      // Nothing half set up is left where the next run would take it as done.
      const exists = yield* fs.exists(directory);
      expect(exists).toBe(false);
      const left = yield* fs.readDirectory(scratch);
      expect(left).toEqual(["java-1"]);

      const java = yield* fakeJava(scratch, 0);
      const jars = yield* paperJars(java, "paper.jar", directory);
      expect(jars).toEqual([path.join(directory, "versions/1.21.8/paper-1.21.8.jar"), path.join(directory, "libraries/com/example/library.jar")]);
      // Set up once: a later run takes the jars without Java.
      const again = yield* paperJars(path.join(scratch, "no-java"), "paper.jar", directory);
      expect(again).toEqual(jars);
    })), 30_000);
});
