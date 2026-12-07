import { summary } from "@minekube/vite/Manifest";
import { gamesFolder, install, minestomBundlesFolder, proxyBundlesFolder } from "@minekube/vite/Install";
import { apiOf, type Config, deployable, devInstances } from "@minekube/vite/Config";
import { type BundleSource, instanceLabel } from "@minekube/network/Registry";
import { Array, Clock, Config as EffectConfig, Console, Effect, FileSystem, Option, Order, Path, Predicate, Record, Schema, Semaphore, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { devAddresses, devDirectoriesIn, devNetworkName, devSlot } from "@minekube/vite/DevSlot";
import { devHost } from "./host.ts";
import { ensureFixed, replaceInstancesFlag } from "./instances.ts";
import { managerClient, refused } from "./minekube-api.ts";
import { home, javaExecutable } from "./installation.ts";
import { listening } from "./relay.ts";
import { ensureEula, eulaMissing } from "./eula.ts";
import { preparedMinestom, preparedPaper, privateApi, serverPlatform } from "./server.ts";
import { commandApi, resolveApi } from "./apis.ts";
import { projectFor } from "./start.ts";
import { missingParts } from "./parts.ts";
import * as Project from "./project.ts";
import { readProperties, runtimeData } from "./server.ts";
import { followSlot, inChosenSlot, slotFlag } from "./slot.ts";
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
  Flag.withMetavar("dir"),
  Flag.withDescription("Where Paper bundles go. Defaults to the dev server: server in the Minekube home (server-N in dev slot N)."),
);

const minestomFlag = Flag.String("minestom").pipe(
  Flag.optional,
  Flag.withMetavar("dir"),
  Flag.withDescription("Where Minestom bundles go. Defaults to the Minestom dev server: minestom in the Minekube home (minestom-N in dev slot N)."),
);

const proxyFlag = Flag.String("proxy").pipe(
  Flag.optional,
  Flag.withMetavar("dir"),
  Flag.withDescription("Where Velocity bundles go. Defaults to the dev network's proxy (mk server --network): network/velocity in the Minekube home (network-N/velocity in dev slot N)."),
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
  // In the network dev.join names, the API mk deploy would use (MINEKUBE_API, the project's, this build's); else the local one.
  let api = config.dev?.join === undefined
    ? yield* resolveApi(at.api)
    : yield* commandApi(Option.none(), { project: Option.fromUndefinedOr(config.api), fallback: "build" });
  const warn = (what: string) => (error: { readonly message: string }) => Console.error(`Warning: ${what} in ${network} at ${api}: ${error.message}`);
  if (network === devNetworkName && config.dev?.join === undefined) {
    const accepted = eula;
    const versions = (platform: "paper" | "minestom") =>
      Array.filter([config[platform]?.version, ...Array.map(Record.values(fixed), (instance) => (instance.platform === platform ? instance.version : undefined))], Predicate.isNotUndefined);
    // The developer is who mk is logged in as at the project's API (MINEKUBE_API, else its api, else the local one).
    const override = yield* EffectConfig.option(EffectConfig.String("MINEKUBE_API"));
    const account = yield* apiOf(config, override);
    const local = yield* devHost({ eula: accepted, versions: { paper: versions("paper"), minestom: versions("minestom") }, instances: Record.keys(fixed), account }).pipe(
      Effect.asSome,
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

/**
 * The dev server for the project's game bundles, Paper or Minestom as `mk server` picks, in the background until
 * `mk dev` ends, unless one runs in this slot already (`mk server`), which then stays as it is, or `--server` or
 * `--minestom` name another. A Paper server starts once the Minecraft EULA is accepted. With `dev.loginServer` it is
 * the local API's login server, as `mk server --login-server` makes it.
 */
const devServer = Effect.fn("devServer")(function* (root: string, eula: boolean, targets: DevTargets) {
  const config = yield* Project.config(root);
  const addresses = yield* devAddresses;
  const port = config.dev?.port ?? addresses.server.port;
  const chosen = devServerPlatform({ config, targets, eula });
  if (Option.isNone(chosen) || (yield* listening(port))) return;
  const platform = chosen.value;
  const join = Option.fromUndefinedOr(config.dev?.join);
  const loginServer = config.dev?.loginServer === true;
  // Public in the network dev.join names at the API mk deploy would use; private otherwise, at the project's API, or
  // the local one for the local API's login server.
  const api = Option.isSome(join)
    ? yield* commandApi(Option.none(), { project: Option.fromUndefinedOr(config.api), fallback: "build" })
    : yield* privateApi({ project: apiOf(config, Option.none()).pipe(Effect.flatMap(resolveApi)), loginServer });
  const java = yield* javaExecutable(Option.none());
  const directory = yield* (platform === "minestom" ? defaultMinestom : defaultServer);
  // Set up here, its steps done before mk dev prints more; then it runs in the background.
  const prepared = Effect.gen(function* () {
    const { run } = platform === "minestom" ? yield* preparedMinestom({ directory, java, join, api, relay: Option.none(), port, project: Option.some(config), loginServer, console: false }) : yield* preparedPaper({ directory, java, eula: true, join, api, relay: Option.none(), port, project: root, loginServer, console: false });
    return { run };
  });
  yield* prepared.pipe(
    Effect.flatMap(({ run }) =>
      run.pipe(
        Effect.flatMap((code) => Console.error(`The dev server stopped (exit code ${code}); its log: ${directory}/logs/latest.log`)),
        Effect.catch((error) => Console.error(`The dev server stopped: ${error.message}`)),
        Effect.forkScoped,
      )
    ),
    Effect.catch((error) => Console.error(`The dev server does not run: ${error.message}`)),
  );
});

/**
 * Which dev server `mk dev` starts for the project `config`: the platform `mk server` picks, when the project has game
 * bundles for it, `--server` or `--minestom` names no other server for them, and for Paper the EULA is accepted.
 */
export const devServerPlatform = ({ config, targets, eula }: { readonly config: Config; readonly targets: DevTargets; readonly eula: boolean }): Option.Option<"paper" | "minestom"> => {
  const platform = serverPlatform(Option.none(), Option.some(config));
  const games = Array.some(Record.values(config.bundles), (bundle) => bundle.platform === platform);
  const elsewhere = platform === "minestom" ? targets.minestom : targets.server;
  return games && Option.isNone(elsewhere) && (platform === "minestom" || eula) ? Option.some(platform) : Option.none();
};

/** Whether the Minecraft EULA was accepted for this slot's dev server (`mk server --accept-eula`). */
const devServerAccepted = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* defaultServer;
  const text = yield* fs.readFileString(path.join(server, "eula.txt")).pipe(Effect.orElseSucceed(() => ""));
  return String.includes("eula=true")(text);
});

/** A recording someone played in: one with an `Update` entry, so it replays more than a mount. */
const played = (text: string) => String.includes(`"_tag":"Update"`)(text);

/**
 * The newest recording of the project's bundles in `roots` (the recordings folders of the dev servers) that someone
 * played in, made since `since`: the one to copy into `recordings/` for a replay test.
 */
const newestPlayed = Effect.fn("newestPlayed")(function* (roots: ReadonlyArray<string>, bundles: ReadonlyArray<string>, since: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folders = Array.flatMap(roots, (root) => Array.map(bundles, (bundle) => path.join(root, bundle)));
  const files = yield* Effect.forEach(folders, (folder) =>
    fs.readDirectory(folder).pipe(
      Effect.map(Array.filter(String.endsWith(".ndjson"))),
      Effect.map(Array.map((name) => path.join(folder, name))),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    ), { concurrency: 1 });
  const dated = yield* Effect.forEach(Array.flatten(files), (file) =>
    fs.stat(file).pipe(
      Effect.map((info) => ({ file, modified: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }) })),
      Effect.orElseSucceed(() => ({ file, modified: 0 })),
    ), { concurrency: 1 });
  const newestFirst = Array.sort(Array.filter(dated, ({ modified }) => modified >= since), Order.flip(Order.mapInput(Order.Number, ({ modified }: { readonly modified: number }) => modified)));
  for (const { file } of newestFirst) {
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    if (played(text)) return Option.some(file);
  }
  return Option.none<string>();
});

/** Names the newest recording someone played in since `since`, for the replay test, as `mk dev` stops. */
const nameRecording = (roots: ReadonlyArray<string>, bundles: ReadonlyArray<string>, root: string, since: number) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const newest = yield* newestPlayed(roots, bundles, since);
    yield* Option.match(newest, {
      onNone: () => Console.log("Nobody played in this session's recordings, so none is worth keeping."),
      onSome: (file) =>
        Console.log(`The newest recording someone played in: ${file}\nCopy it into ${path.join(path.relative(process.cwd(), root) || ".", "recordings")}/ and bun test replays it.`),
    });
  });

/** Where players join while `mk dev` runs, and what each address is for. */
const describeJoins = Effect.fn("describeJoins")(function* (server: string, platforms: ReadonlyArray<string>) {
  const addresses = yield* devAddresses;
  const slot = yield* devSlot;
  const settings = yield* readProperties(server).pipe(Effect.option);
  const port = Option.getOrElse(Option.flatMapNullishOr(settings, (read) => read.get("server-port")), () => `${addresses.server.port}`);
  const lines = [
    ...(Array.contains(platforms, "paper") || Array.contains(platforms, "minestom")
      ? [`Join localhost:${port}, the dev server, or let mk client${slot === 0 ? "" : ` --slot ${slot}`} join it: each save swaps the new build in, players connected.`]
      : []),
    ...(Array.contains(platforms, "velocity") ? [`Velocity bundles run on the dev network's proxy: join localhost:${addresses.network.relay} (mk server --network).`] : []),
    `Devtools: http://127.0.0.1:${addresses.devtools}`,
    ...Array.map(missingParts(platforms), (part) => (part === "proxy" ? "No proxy code for your network yet: mk add proxy adds it." : "No game yet: mk add game adds one for Paper.")),
  ];
  yield* Console.log(Array.join(lines, "\n"));
});

const slotOrPortHint = "The dev slot (--slot, MINEKUBE_DEV_SLOT or dev.slot) picks the dev server, its ports and the devtools.";

/** Where `mk dev` installs each platform's bundles: the flags' folders, else the dev servers of this slot. */
export interface DevTargets {
  readonly server: Option.Option<string>;
  readonly minestom: Option.Option<string>;
  readonly proxy: Option.Option<string>;
}

/** `mk dev` of the project in `root`, in the dev slot `slot` picks, until interrupted. */
export const develop = Effect.fn("develop")(function* (
  root: string,
  options: DevTargets & { readonly replaceInstances: boolean; readonly eula: boolean; readonly slot: Option.Option<number> },
) {
  const project = yield* Project.config(root);
  yield* inChosenSlot(options.slot, Option.some(project))(Effect.gen(function* () {
    const path = yield* Path.Path;
    // The types of the versions the project names, so the editor and `bun run check` see what its servers run.
    yield* projectTypes(root);
    // The agent's devtools are this slot's.
    yield* followSlot(root);
    // The Minecraft EULA once for every Paper server mk dev starts: the dev server's and the fixed instances'.
    const paper = Array.some(Record.values(project.bundles), (bundle) => bundle.platform === "paper") ||
      Array.some(Record.values(project.instances ?? {}), (instance) => instance.platform === "paper");
    const eula = paper && ((yield* devServerAccepted) || (yield* ensureEula(options.eula)));
    if (paper && !eula) yield* Console.log(eulaMissing);
    const deploy = yield* ensureDevInstances(root, options.replaceInstances, eula);
    yield* devServer(root, eula, options);
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const servers = {
      server: Option.isSome(options.server) ? path.resolve(options.server.value) : yield* defaultServer,
      minestom: Option.isSome(options.minestom) ? path.resolve(options.minestom.value) : yield* defaultMinestom,
      proxy: Option.isSome(options.proxy) ? path.resolve(options.proxy.value) : yield* defaultProxy,
      clients: yield* defaultClients,
    };
    const platforms = Array.map(Record.values(project.bundles), (bundle) => bundle.platform);
    yield* describeJoins(Array.contains(platforms, "paper") ? servers.server : servers.minestom, platforms);
    const since = yield* Clock.currentTimeMillis;
    const recordings = [
      path.join(servers.server, runtimeData.paper, "recordings"),
      path.join(servers.minestom, runtimeData.minestom, "recordings"),
      path.join(servers.proxy, "plugins/minekube/recordings"),
    ];
    yield* Effect.addFinalizer(() => nameRecording(recordings, Record.keys(project.bundles), root, since).pipe(Effect.ignore));
    yield* Project.dev(root, servers, Option.match(deploy, { onNone: () => undefined, onSome: (onBuilt) => (built) => Effect.runPromiseWith(context)(onBuilt(built)) }));
  }));
}, Effect.scoped);

export const devCommand = Command.make("dev", {
  root: rootArgument,
  server: serverFlag,
  minestom: minestomFlag,
  proxy: proxyFlag,
  replaceInstances: replaceInstancesFlag,
  eula: Flag.Boolean("accept-eula").pipe(Flag.withDefault(false), Flag.withDescription(
    "Accept the Minecraft EULA (https://aka.ms/MinecraftEULA) for the Paper servers mk dev starts, and remember it on this machine, as mk eula accept does. A person at a terminal is asked instead.",
  )),
  slot: slotFlag,
  init: Flag.Boolean("init").pipe(Flag.withDefault(false), Flag.withDescription(
    "Without a project in the folder, create a game there first, as mk init does, without asking: the folder must be new or empty.",
  )),
}, ({ root, server, minestom, proxy, replaceInstances, eula, slot, init }) =>
  Effect.gen(function* () {
    const project = yield* projectFor({ root, init });
    yield* develop(project, { server, minestom, proxy, replaceInstances, eula, slot });
  }),
).pipe(
  Command.withShortDescription("Build the bundles and swap them in on every save"),
  Command.withDescription(
    "Build the bundles vite.config.ts names, as vite dev does, and install each where its platform runs on this machine: Paper bundles on the dev server, " +
      "Minestom bundles on the Minestom dev server, Velocity bundles on the dev proxy, client bundles in the daemon's clients. " +
      "Every save of a file they import builds them again, and the runtimes swap them in, players connected.\n\n" +
      "For Paper bundles it starts the dev server, as mk server does, unless one runs in this dev slot, and stops it when it ends. " +
      "A person accepts the Minecraft EULA for it once on this machine, at a prompt; an agent passes --accept-eula.\n\n" +
      "First it generates the project's platform types, as mk types does, and ensures its fixed instances (instances), as mk deploy does: " +
      "in the network dev.join names, else in the local dev network. There the local API and relay start unless they run, the process host runs the instances " +
      "as processes on this machine, a player's login wakes them, and each build that changed is deployed to them, as mk deploy does.\n\n" +
      "It prints where to join, and when it stops, the newest recording someone played in. " + slotOrPortHint + "\n\n" +
      "Without a project in the folder, mk asks a person for a name and a folder and creates a game there, as mk init does; --init creates it in the folder named, new or empty, without asking.",
  ),
  Command.withExamples([
    { command: "mk dev", description: "Develop the project here, with the dev server; without a project, create one" },
    { command: "mk dev ../my-game", description: "Develop another project" },
    { command: "mk dev --init my-game", description: "Create the game my-game, then develop it" },
  ]),
);

export const buildCommand = Command.make("build", { root: rootArgument }, ({ root }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { outDir, manifest } = yield* Project.build(root);
    yield* Console.log(`Built ${summary(manifest.bundles)} into ${path.relative(process.cwd(), outDir) || "."}, with minekube.json`);
  }),
).pipe(
  Command.withShortDescription("Build the bundles into dist/"),
  Command.withDescription("Build the bundles vite.config.ts names into dist/, as vite build does, with minekube.json naming each with its platform and SHA-256. mk deploy uploads what dist/ holds."),
);
