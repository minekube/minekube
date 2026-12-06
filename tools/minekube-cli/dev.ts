import { summary } from "@minekube/vite/Manifest";
import { gamesFolder, install, minestomBundlesFolder, proxyBundlesFolder } from "@minekube/vite/Install";
import { devInstances } from "@minekube/vite/Config";
import { Array, Console, Effect, FileSystem, Path, Record, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { devDirectoriesIn } from "@minekube/vite/DevSlot";
import { ensureFixed, replaceInstancesFlag } from "./instances.ts";
import { home } from "./installation.ts";
import * as Project from "./project.ts";
import { projectTypes } from "./types.ts";

export { buildBundle } from "./project.ts";

/** The dev directories of the dev slot MINEKUBE_DEV_SLOT names, in the Minekube home. */
const directories = Effect.flatMap(home, devDirectoriesIn);

/** The dev server `mk server` runs, in the Minekube home (`server`, `server-<slot>` past slot 0). */
export const defaultServer = Effect.map(directories, ({ server }) => server);

/** The Minestom dev server `mk server` runs in a Minestom project, in the Minekube home (`minestom`, `minestom-<slot>` past slot 0). */
export const defaultMinestom = Effect.map(directories, ({ minestom }) => minestom);

/** The dev network `mk server --network` runs: `velocity`, `lobby` and `arena` directories, in the Minekube home. */
export const defaultNetwork = Effect.map(directories, ({ network }) => network);

export const defaultProxy = Effect.map(directories, ({ proxy }) => proxy);

/** The clients the daemon runs (`mk daemon`), a directory each, in the Minekube home. */
export const defaultClients = Effect.map(directories, ({ clients }) => clients);

/** Installs a game bundle on the Paper server in `server`, as `<id>.js`. */
export const installGame = Effect.fn("installGame")(function* (server: string, id: string, bundle: string) {
  return yield* install(gamesFolder(server), id, bundle);
});

/** Installs a game bundle on the Minestom server in `server`, as `<id>.js`. */
export const installMinestomBundle = Effect.fn("installMinestomBundle")(function* (server: string, id: string, bundle: string) {
  return yield* install(minestomBundlesFolder(server), id, bundle);
});

/** Installs a proxy bundle on the Velocity proxy in `proxy`, as `<id>.js`. */
export const installProxyBundle = Effect.fn("installProxyBundle")(function* (proxy: string, id: string, bundle: string) {
  return yield* install(proxyBundlesFolder(proxy), id, bundle);
});

class NoSuchBundle extends Schema.TaggedError<NoSuchBundle, { readonly brand: unique symbol }>()("NoSuchBundle", { project: Schema.String, bundle: Schema.String }) {
  override get message() {
    return `${this.project}'s vite.config.ts names no bundle ${this.bundle}`;
  }
}

/** Builds the project in `project` as `mk build` does, and returns the bundle `name` from `dist/`, for a test to install. */
export const projectBundle = Effect.fn("projectBundle")(function* (project: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { outDir, manifest } = yield* Project.build(project);
  const bundle = Array.findFirst(manifest.bundles, (built) => built.name === name);
  if (bundle._tag === "None") return yield* NoSuchBundle.make({ project, bundle: name });
  return yield* fs.readFileString(path.join(outDir, bundle.value.file));
});

const rootArgument = Argument.String("root").pipe(
  Argument.withDefault("."),
  Argument.withDescription("The project: the directory with its vite.config.ts, as for vite."),
);

const serverFlag = Flag.String("server").pipe(
  Flag.optional,
  Flag.withDescription("Server directory to install Paper bundles into. Defaults to the dev server, `server` in the Minekube home (~/.minekube, .dev in a Minekube checkout, or MINEKUBE_HOME; `server-N` in dev slot N, MINEKUBE_DEV_SLOT)."),
);

const minestomFlag = Flag.String("minestom").pipe(
  Flag.optional,
  Flag.withDescription("Server directory to install Minestom bundles into. Defaults to the Minestom dev server, `minestom` in the Minekube home (`minestom-N` in dev slot N)."),
);

const proxyFlag = Flag.String("proxy").pipe(
  Flag.optional,
  Flag.withDescription("Velocity directory to install Velocity bundles into. Defaults to the dev network's proxy (`mk server --network`), `network/velocity` in the Minekube home (`network-N/velocity` in dev slot N)."),
);

/**
 * Ensures the project's fixed instances where it develops (`devInstances`), as `mk deploy` does in a target's network.
 * A refusal is a warning: the bundles build and install all the same.
 */
const ensureDevInstances = Effect.fn("ensureDevInstances")(function* (root: string, replace: boolean) {
  const config = yield* Project.config(root);
  if (Record.isEmptyReadonlyRecord(config.instances ?? {})) return;
  const { api, network } = yield* devInstances(config);
  yield* ensureFixed(api, network, config, replace).pipe(
    Effect.catch((error) => Console.error(`Warning: the instances of vite.config.ts are not ensured in ${network} at ${api}: ${error.message}`)),
  );
});

export const devCommand = Command.make("dev", {
  root: rootArgument,
  server: serverFlag,
  minestom: minestomFlag,
  proxy: proxyFlag,
  replaceInstances: replaceInstancesFlag,
}, ({ root, server, minestom, proxy, replaceInstances }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    // The types of the versions the project names, so the editor and `bun run check` see what its servers run.
    yield* projectTypes(root);
    yield* ensureDevInstances(root, replaceInstances);
    yield* Project.dev(root, {
      server: server._tag === "Some" ? path.resolve(server.value) : yield* defaultServer,
      minestom: minestom._tag === "Some" ? path.resolve(minestom.value) : yield* defaultMinestom,
      proxy: proxy._tag === "Some" ? path.resolve(proxy.value) : yield* defaultProxy,
      clients: yield* defaultClients,
    });
  }),
).pipe(Command.withDescription(
  "Generate the project's platform types as mk types does, ensure its fixed instances (instances) in the network dev.join names, else in the local dev network, as mk deploy does, then build the bundles vite.config.ts names, install each where its platform runs on this machine (Paper bundles on the dev server, Minestom bundles on the Minestom dev server, " +
    "Velocity bundles on the dev proxy, " +
    "client bundles in the daemon's clients), and again on every save of a file they import, as vite dev does. The runtimes swap them in, players connected.",
));

export const buildCommand = Command.make("build", { root: rootArgument }, ({ root }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { outDir, manifest } = yield* Project.build(root);
    yield* Console.log(`Built ${summary(manifest.bundles)} into ${path.relative(process.cwd(), outDir) || "."}, with minekube.json`);
  }),
).pipe(Command.withDescription("Build the bundles vite.config.ts names into dist/, with minekube.json naming each with its platform and SHA-256, as vite build does. mk deploy uploads what it holds."));
