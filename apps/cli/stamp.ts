/**
 * The API a release was made for, written into the `@minekube/alchemy` tarball as `minekube.api` in its package.json:
 * the default (`defaultApi`, `@minekube/alchemy/ReleasedApi`) of a stack that names no API, the same one the CLI's
 * manifest names, so `alchemy` alone and `mk` agree.
 */
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { tarExecutable } from "./installation.ts";

const PackageJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), { space: 2 });

class StampFailed extends Schema.TaggedError<StampFailed, { readonly brand: unique symbol }>()("StampFailed", { tarball: Schema.String, exitCode: Schema.Int }) {
  override get message() {
    return `tar exited with code ${this.exitCode} for ${this.tarball}`;
  }
}

/** Writes `api` into the package.json of the npm tarball `tarball`, in place. */
export const stampApi = Effect.fn("stampApi")(function* (given: { readonly tarball: string; readonly api: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-stamp-" });
  // macOS tar would add ._ files of extended attributes without COPYFILE_DISABLE.
  const executable = yield* tarExecutable;
  const tar = (args: ReadonlyArray<string>) =>
    spawner.exitCode(ChildProcess.make(executable, args, { stdin: "ignore", stdout: "ignore", stderr: "inherit", env: { COPYFILE_DISABLE: "1" }, extendEnv: true })).pipe(
      Effect.flatMap((exitCode) => (exitCode === 0 ? Effect.void : Effect.fail(StampFailed.make({ tarball: given.tarball, exitCode })))),
    );
  yield* tar(["-xzf", given.tarball, "-C", work]);
  const file = path.join(work, "package", "package.json");
  const manifest = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeEffect(PackageJson)));
  const stamped = yield* Schema.encodeEffect(PackageJson)({ ...manifest, minekube: { api: given.api } });
  yield* fs.writeFileString(file, `${stamped}\n`);
  yield* tar(["-czf", given.tarball, "-C", work, "package"]);
}, Effect.scoped);
