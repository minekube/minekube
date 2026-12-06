import { summary } from "@minekube/vite/Manifest";
import { gamesFolder, install, minestomBundlesFolder, proxyBundlesFolder } from "@minekube/vite/Install";
import { type Config, deployable, devInstances } from "@minekube/vite/Config";
import { type BundleSource, instanceLabel } from "@minekube/network/Registry";
import { Array, Console, Effect, FileSystem, Option, Order, Path, Predicate, Record, Schema, Semaphore, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { devDirectoriesIn, devNetworkName } from "@minekube/vite/DevSlot";
import { devHost } from "./host.ts";
import { ensureFixed, replaceInstancesFlag } from "./instances.ts";
import { managerClient, refused } from "./minekube-api.ts";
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
 * In the dev network at the local API it first lets the process host run them, and runs it (`devHost`), so they wake
 * when a player joins with no setup. A refusal is a warning: the bundles build and install all the same.
 */
const ensureDevInstances = Effect.fn("ensureDevInstances")(function* (root: string, replace: boolean, eula: boolean) {
  const config = yield* Project.config(root);
  const fixed = config.instances ?? {};
  if (Record.isEmptyReadonlyRecord(fixed)) return Option.none();
  const at = yield* devInstances(config);
  const { network } = at;
  let api = at.api;
  const warn = (what: string) => (error: { readonly message: string }) => Console.error(`Warning: ${what} in ${network} at ${api}: ${error.message}`);
  if (network === devNetworkName && config.dev?.join === undefined) {
    // The EULA of the dev server, accepted once with mk server --accept-eula, counts for the instances too.
    const accepted = eula || (yield* devServerAccepted);
    const paper = Array.some(Record.values(fixed), (instance) => instance.platform === "paper");
    if (paper && !accepted) yield* Console.log("The fixed Paper instances start once you accept the Minecraft EULA (https://aka.ms/MinecraftEULA): mk dev --accept-eula");
    const versions = (platform: "paper" | "minestom") =>
      Array.filter([config[platform]?.version, ...Array.map(Record.values(fixed), (instance) => (instance.platform === platform ? instance.version : undefined))], Predicate.isNotUndefined);
    const local = yield* devHost({ eula: accepted, versions: { paper: versions("paper"), minestom: versions("minestom") }, instances: Record.keys(fixed) }).pipe(
      Effect.asSome,
      Effect.catchTag("NeedsCheckout", () =>
        Effect.as(Console.log("The fixed instances run on this machine from a Minekube checkout only, for now: mk dev builds and installs the bundles without them"), Option.none())),
      Effect.catch((error) => Effect.as(warn("the process host does not run the instances")(error), Option.none())),
    );
    if (Option.isNone(local)) return Option.none();
    api = local.value;
    yield* ensureFixed(api, network, config, replace).pipe(Effect.catch(warn("the instances of vite.config.ts are not ensured")));
    const deploy = yield* deployToInstances(api, config);
    return Option.some(deploy);
  }
  yield* ensureFixed(api, network, config, replace).pipe(Effect.catch(warn("the instances of vite.config.ts are not ensured")));
  return Option.none();
});

/**
 * Deploys the project's server bundles to its fixed instances in the local dev network, as `mk deploy` deploys to a
 * target, so they run the game as a deployed server does: once each has built, and again on each build that changed
 * one. Each instance by its own label (`minekube.com/instance=<name>`); a running one swaps it in, players connected.
 */
const deployToInstances = Effect.fn("deployToInstances")(function* (api: string, config: Config) {
  const client = yield* managerClient(api);
  const servers = Array.filter(Record.toEntries(config.bundles), ([, bundle]) => deployable(bundle.platform));
  const instances = Record.keys(config.instances ?? {});
  const latest = new Map<string, BundleSource>();
  let deployed = new Map<string, string>();
  const lock = yield* Semaphore.make(1);
  return (built: { readonly name: string; readonly platform: string; readonly source: string }) =>
    lock.withPermits(1)(Effect.gen(function* () {
      const entry = Array.findFirst(servers, ([name]) => name === built.name);
      if (Option.isNone(entry)) return;
      const platform = entry.value[1].platform;
      if (!deployable(platform)) return;
      const version = config[platform]?.version;
      latest.set(built.name, { name: built.name, platform, source: built.source, ...(version === undefined ? {} : { version }) });
      // Every server bundle once, then only what changed.
      if (latest.size < servers.length) return;
      const bundles = Array.sort([...latest.values()], Order.mapInput(Order.String, (bundle: BundleSource) => bundle.name));
      if (Array.every(bundles, (bundle) => deployed.get(bundle.name) === bundle.source)) return;
      let revisionId = "";
      for (const instance of instances) {
        const revision = yield* refused(client.admin.publish({
          payload: { network: devNetworkName, selector: `${instanceLabel}=${instance}`, bundles, message: "mk dev" },
        }));
        revisionId = revision.id;
      }
      deployed = new Map(Array.map(bundles, (bundle) => [bundle.name, bundle.source] as const));
      yield* Console.log(`Deployed ${Array.join(Array.map(bundles, (bundle) => bundle.name), ", ")} to ${Array.join(instances, ", ")} as version ${String.slice(revisionId, 0, 12)}`);
    }).pipe(Effect.catch((error) => Console.error(`Warning: the instances do not get this build: ${error.message}`))));
});

/** Whether the Minecraft EULA was accepted for this slot's dev server (`mk server --accept-eula`). */
const devServerAccepted = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* defaultServer;
  const text = yield* fs.readFileString(path.join(server, "eula.txt")).pipe(Effect.orElseSucceed(() => ""));
  return String.includes("eula=true")(text);
});

export const devCommand = Command.make("dev", {
  root: rootArgument,
  server: serverFlag,
  minestom: minestomFlag,
  proxy: proxyFlag,
  replaceInstances: replaceInstancesFlag,
  eula: Flag.Boolean("accept-eula").pipe(Flag.withDefault(false), Flag.withDescription(
    "Accept the Minecraft EULA (https://aka.ms/MinecraftEULA) for the Paper servers of the project's instances, which the process host runs. Accepted for the dev server already (mk server --accept-eula), it counts for them too.",
  )),
}, ({ root, server, minestom, proxy, replaceInstances, eula }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    // The types of the versions the project names, so the editor and `bun run check` see what its servers run.
    yield* projectTypes(root);
    const deploy = yield* ensureDevInstances(root, replaceInstances, eula);
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    yield* Project.dev(root, {
      server: server._tag === "Some" ? path.resolve(server.value) : yield* defaultServer,
      minestom: minestom._tag === "Some" ? path.resolve(minestom.value) : yield* defaultMinestom,
      proxy: proxy._tag === "Some" ? path.resolve(proxy.value) : yield* defaultProxy,
      clients: yield* defaultClients,
    }, Option.match(deploy, { onNone: () => undefined, onSome: (onBuilt) => (built) => Effect.runPromiseWith(context)(onBuilt(built)) }));
  }).pipe(Effect.scoped),
).pipe(Command.withDescription(
  "Generate the project's platform types as mk types does, ensure its fixed instances (instances) in the network dev.join names, else in the local dev network, where the local API and relay start unless they run, the process host runs them as processes on this machine and a player's login wakes them, as mk deploy does, then build the bundles vite.config.ts names, install each where its platform runs on this machine (Paper bundles on the dev server, Minestom bundles on the Minestom dev server, " +
    "Velocity bundles on the dev proxy, " +
    "client bundles in the daemon's clients), and again on every save of a file they import, as vite dev does; in the local dev network it also deploys each build that changed to the fixed instances, as mk deploy does. The runtimes swap them in, players connected.",
));

export const buildCommand = Command.make("build", { root: rootArgument }, ({ root }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { outDir, manifest } = yield* Project.build(root);
    yield* Console.log(`Built ${summary(manifest.bundles)} into ${path.relative(process.cwd(), outDir) || "."}, with minekube.json`);
  }),
).pipe(Command.withDescription("Build the bundles vite.config.ts names into dist/, with minekube.json naming each with its platform and SHA-256, as vite build does. mk deploy uploads what it holds."));
