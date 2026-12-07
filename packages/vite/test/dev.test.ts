/**
 * `vite dev` and `mk dev`: every save reaches the dev servers, however the editor saves it, and whatever `onBuilt`
 * (the deploy to the fixed instances) does meanwhile.
 */
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "bun:test";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- onReport is a plain callback: the write must be done before it returns.
import { writeFileSync } from "node:fs";
import { Array, Effect, FileSystem, Option, Path, Schedule, Schema, type Scope, String } from "effect";
import { dev } from "../src/core.ts";

const fixture = `${import.meta.dir}/fixture`;

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** Until `check` holds, for at most 30 seconds. */
const eventually = <E, R>(reason: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.flatMap(check, (ok) => (ok ? Effect.void : Effect.fail(Waiting.make({ reason })))).pipe(
    Effect.retry({ schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "30 seconds" })), while: Schema.is(Waiting) }),
  );

/** As `mk dev`'s deploy to a local API that does not answer: notes each build handed over and never ends. */
const hanging = (handedOver: Array<string>) => (built: { readonly name: string }) => {
  handedOver.push(built.name);
  return Effect.runPromise(Effect.never);
};

/** Notes each build handed over with its source. */
const recording = (handed: Array<{ readonly name: string; readonly source: string }>) => (built: { readonly name: string; readonly source: string }) => {
  handed.push({ name: built.name, source: built.source });
  return Effect.runPromise(Effect.void);
};

/**
 * Writes over `file`, the build of the bundle `name`, the moment its install is reported, before onBuilt gets that
 * build: as a newer build half written. Only on that bundle's report: another bundle's comes at any time, also between
 * the write of this one's build and its read.
 */
const overwriting = ({ file, name }: { readonly file: string; readonly name: string }) => (report: { readonly _tag: string; readonly name?: string }) => {
  if (report._tag === "Installed" && report.name === name) writeFileSync(file, "// a newer build, half written");
};

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

describe("vite dev", () => {
  it("installs every save on the dev server while onBuilt hangs, also a save that replaces the file", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // A copy of the fixture beside it, where its imports resolve as the fixture's do.
      const root = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".dev-" });
      yield* fs.copy(fixture, root);
      const servers = yield* fs.makeTempDirectoryScoped({ prefix: "dev-servers-" });
      const dirs = { server: path.join(servers, "server"), minestom: path.join(servers, "minestom"), proxy: path.join(servers, "proxy"), clients: path.join(servers, "clients") };
      const game = path.join(root, "src", "game.ts");
      const installed = path.join(dirs.server, "plugins", "Minekube", "games", "game.js");
      const onServer = (mark: string) => fs.readFileString(installed).pipe(Effect.map(String.includes(`"${mark}"`)), Effect.orElseSucceed(() => false));
      const handedOver: Array<string> = [];
      const onBuilt = hanging(handedOver);
      const controller = yield* Effect.acquireRelease(Effect.sync(() => new AbortController()), (aborting) => Effect.sync(() => aborting.abort()));
      yield* Effect.forkScoped(Effect.promise(() => dev({ root, servers: dirs, onBuilt, onReport: () => undefined, signal: controller.signal }).catch(() => undefined)));

      yield* eventually("the first build is not installed", onServer("fixture"));
      // Written in place, as most editors do.
      yield* fs.writeFileString(game, `export default { game: "saved-in-place" };\n`);
      yield* eventually("a save in place is not installed", onServer("saved-in-place"));
      // Written beside it and renamed over it, as editors that save atomically do: the file is another one now.
      yield* fs.writeFileString(`${game}.tmp`, `export default { game: "saved-atomically" };\n`);
      yield* fs.rename(`${game}.tmp`, game);
      yield* eventually("an atomic save is not installed", onServer("saved-atomically"));
      // And once more after it: the watch holds the new file too.
      yield* fs.writeFileString(game, `export default { game: "saved-again" };\n`);
      yield* eventually("a save after an atomic one is not installed", onServer("saved-again"));
      // onBuilt got one build, one call at a time, and hangs on it to this day; the installs went on regardless.
      expect(handedOver.length).toBe(1);
    })), 120_000);

  it("hands onBuilt the source it installed, read once, never the file a newer build writes after", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".dev-" });
      yield* fs.copy(fixture, root);
      const servers = yield* fs.makeTempDirectoryScoped({ prefix: "dev-servers-" });
      const dirs = { server: path.join(servers, "server"), minestom: path.join(servers, "minestom"), proxy: path.join(servers, "proxy"), clients: path.join(servers, "clients") };
      const installed = path.join(dirs.server, "plugins", "Minekube", "games", "game.js");
      const built = path.join(root, ".minekube", "dev", "game.js");
      const handed: Array<{ readonly name: string; readonly source: string }> = [];
      const onBuilt = recording(handed);
      // The build file changes between the install and the deploy: what onBuilt gets is still what was installed.
      const onReport = overwriting({ file: built, name: "game" });
      const controller = yield* Effect.acquireRelease(Effect.sync(() => new AbortController()), (aborting) => Effect.sync(() => aborting.abort()));
      yield* Effect.forkScoped(Effect.promise(() => dev({ root, servers: dirs, onBuilt, onReport, signal: controller.signal }).catch(() => undefined)));
      const game = Effect.sync(() => Array.findFirst(handed, (entry) => entry.name === "game"));
      yield* eventually("game was not handed over", Effect.map(game, Option.isSome));
      const found = yield* game;
      const source = Option.match(found, { onNone: () => "", onSome: (entry) => entry.source });
      const onServer = yield* fs.readFileString(installed);
      expect(source).toBe(onServer);
      expect(source).toContain("globalThis.minekubeBundle");
    })), 120_000);
});
