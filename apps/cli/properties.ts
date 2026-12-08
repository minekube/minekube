import { Array, Effect, FileSystem, Option, Path, Schema, String } from "effect";

export class MissingProperty extends Schema.TaggedError<MissingProperty, { readonly brand: unique symbol }>()("MissingProperty", { file: Schema.String, key: Schema.String }) {
  override get message() {
    return `${this.file} has no ${this.key}`;
  }
}

/** Reads keys from one runtime's Gradle properties (`apps/runtimes/<project>`), where versions are pinned once. */
export const gradleProperties = Effect.fn("gradleProperties")(function* <const K extends string>(project: string, keys: ReadonlyArray<K>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.resolve(import.meta.dirname, "../runtimes", project, "gradle.properties");
  const content = yield* fs.readFileString(file);
  const lines = String.split(content, "\n");
  // The loop sets every key of `keys` or fails, which TypeScript cannot follow.
  const values = {} as Record<K, string>;
  for (const key of keys) {
    const line = Array.findFirst(lines, String.startsWith(`${key}=`));
    if (Option.isNone(line)) return yield* MissingProperty.make({ file, key });
    values[key] = String.trim(String.slice(line.value, key.length + 1));
  }
  return values;
});
