// Installs the world renderer's bench (`world/minestom/bench.ts`) on the Minestom dev server and removes it again once it
// logged `world-bench done`; its numbers are in the server's log, the lines starting with `world-bench`. Run it with
// the server of your slot running: `MINEKUBE_DEV_SLOT=9 bun apps/hub/test/world.bench.ts`, then read the log.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { buildBundle, defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import { preludes } from "@minekube/vite/Config";
import { Console, Effect, FileSystem, Path } from "effect";

const id = "world-bench";

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* defaultMinestom;
  const bundle = yield* buildBundle(path.join(import.meta.dir, ".."), "test/world/minestom/bench.ts", preludes.minestom);
  yield* installMinestomBundle(server, id, bundle);
  yield* Console.log(`Installed ${id} on ${server}; it logs world-bench lines and then "world-bench done". Remove ${path.join(server, "minekube/bundles", `${id}.js`)} when done.`);
  void fs;
});

program.pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
