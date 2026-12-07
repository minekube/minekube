/**
 * The process host links shared folders and volumes into an instance's folder and removes that folder whole when the
 * instance starts again or goes: the removal takes the link, never what it points at. On Windows the link is a
 * junction, which CI checks there.
 */
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path, type Scope } from "effect";
import { linkDirectory, pointsAt } from "./links.ts";

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(BunServices.layer)));

describe("linkDirectory", () => {
  test("a link that reads back as its target, and whose folder goes without what it points at", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-links-" }).pipe(Effect.flatMap(fs.realPath));
      const volume = path.join(work, "volumes", "world");
      yield* fs.makeDirectory(path.join(volume, "region"), { recursive: true });
      yield* fs.writeFileString(path.join(volume, "region", "r.0.0.mca"), "a world");
      const data = path.join(work, "instance", "data");
      yield* fs.makeDirectory(data, { recursive: true });
      const link = path.join(data, "world");
      yield* linkDirectory({ target: volume, link });

      const read = yield* fs.readLink(link);
      expect(pointsAt({ read, target: volume })).toBe(true);
      const through = yield* fs.readFileString(path.join(link, "region", "r.0.0.mca"));
      expect(through).toBe("a world");

      yield* fs.remove(path.join(work, "instance"), { recursive: true, force: true });
      const instanceGone = !(yield* fs.exists(path.join(work, "instance")));
      expect(instanceGone).toBe(true);
      const world = yield* fs.readFileString(path.join(volume, "region", "r.0.0.mca"));
      expect(world).toBe("a world");
    })));
});
