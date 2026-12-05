import { Data, Effect, FileSystem, Path } from "effect";

export class MissingProperty extends Data.TaggedError("MissingProperty")<{ readonly file: string; readonly key: string }> {
  override get message() {
    return `${this.file} has no ${this.key}`;
  }
}

/** Reads keys from one of the repo's Gradle properties files, where versions are pinned once. */
export const gradleProperties = Effect.fn("gradleProperties")(function* <const K extends string>(project: string, keys: ReadonlyArray<K>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.resolve(import.meta.dirname, "../../apps", project, "gradle.properties");
  const lines = (yield* fs.readFileString(file)).split("\n");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the loop sets every key of `keys` or fails, which TypeScript cannot follow.
  const values = {} as Record<K, string>;
  for (const key of keys) {
    const value = lines.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1).trim();
    if (value === undefined) return yield* new MissingProperty({ file, key });
    values[key] = value;
  }
  return values;
});
