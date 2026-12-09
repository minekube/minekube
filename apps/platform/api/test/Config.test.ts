import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Option, Path, String } from "effect";
import { deployedConfig } from "../src/Api.ts";

// Every name the Worker's init reads with Config is one it declares as its env (`deployedConfig`), or a change of it
// alone never reaches the deployed Worker. The props' own reads (`MINEKUBE_API_DOMAIN`, `MINEKUBE_API_PORT`) come
// before the props' `return`; everything after it in Api.ts, and every other module of the API, is the init's.
const read = /Config\.\w+\([^";]*?"(MINEKUBE_[A-Z_]+)"/gu;
const namesIn = (source: string) => Array.flatMapNullishOr([...String.matchAll(read)(source)], (match) => match[1]);
const propsEnd = "return { main: import.meta.url";

describe("the API's configuration", () => {
  test("every name its init reads is declared as the Worker's env, and no other", () =>
    Effect.runPromise(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const src = path.join(import.meta.dir, "..", "src");
      const entries = yield* fs.readDirectory(src);
      const files = Array.filter(entries, (file) => String.endsWith(file, ".ts"));
      const init = yield* Effect.forEach(files, (file) =>
        Effect.map(fs.readFileString(path.join(src, file)), (text) => {
          if (file !== "Api.ts") return namesIn(text);
          const at = String.indexOf(propsEnd)(text);
          expect(Option.isSome(at)).toBe(true);
          return namesIn(String.slice(Option.getOrElse(at, () => 0))(text));
        }), { concurrency: "unbounded" });
      expect(Array.sort(Array.dedupe(Array.flatten(init)), String.Order)).toEqual(Array.sort(deployedConfig, String.Order));
    }).pipe(Effect.provide(BunServices.layer))));
});
