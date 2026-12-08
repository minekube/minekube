/**
 * A Minekube project as `mk` sees it: a folder with an `alchemy.run.ts`, whose stack declares the network, its servers
 * and the bundles on them. `mk` reads nothing of it: it runs the project's own Alchemy (`alchemy dev`), found the way
 * Node finds a dependency from the project's folder, so the stack and its providers load one copy of Effect and one of
 * `@minekube/alchemy`, the project's. The CLI itself bundles no Alchemy and no Vite.
 */
import { Effect, FileSystem, Path, Schema } from "effect";

export class ProjectFailed extends Schema.TaggedError<ProjectFailed, { readonly brand: unique symbol }>()("ProjectFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** The file a project's stack is in. */
export const stackFile = "alchemy.run.ts";

/** Whether `directory` is a Minekube project: it has a stack. */
export const isProject = Effect.fn("isProject")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.orElseSucceed(fs.exists(path.join(directory, stackFile)), () => false);
});

/** The project in `directory`: its absolute folder, or why it is none. */
export const find = Effect.fn("find")(function* (directory: string) {
  const path = yield* Path.Path;
  const root = path.resolve(directory);
  if (!(yield* isProject(root))) {
    return yield* ProjectFailed.make({ reason: `${root} has no ${stackFile}: a Minekube project declares its network, servers and games there` });
  }
  return root;
});

/** The `alchemy` executable of the project in `root`: its own install, never one of `mk`'s. */
export const alchemyBin = Effect.fn("alchemyBin")(function* (root: string) {
  const path = yield* Path.Path;
  // Its package.json is always exported; the executable is the package's `bin`, beside it.
  const manifest = yield* Effect.try({
    try: () => Bun.resolveSync("alchemy/package.json", root),
    catch: () => ProjectFailed.make({ reason: `${root} has no alchemy installed: run bun install there; every project from mk init has it` }),
  });
  return path.join(path.dirname(manifest), "bin", "cli.js");
});
