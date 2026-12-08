import { loopbackUrls, namedUrls } from "./portless.ts";
import { localJoin, localUrl } from "./addresses.ts";
import { format } from "node:util";
import { summary } from "@minekube/vite/Manifest";
import { DevReport } from "@minekube/vite/DevReport";
import { gamesFolder, install, minestomBundlesFolder, proxyBundlesFolder } from "@minekube/vite/Install";
import { apiOf, type Config, deployable, devInstances } from "@minekube/vite/Config";
import { type BundleSource, instanceLabel } from "@minekube/network/Registry";
import { Array, Cause, Clock, Config as EffectConfig, Console, Deferred, Effect, Fiber, FileSystem, Option, Order, Path, Predicate, Queue, Record, Ref, Schedule, Schema, Scope, Semaphore, Stream, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { devAddresses, devDirectoriesIn, devNetworkName, devSlot } from "@minekube/vite/DevSlot";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { presentation } from "./audience.ts";
import { type Action, type Stopping, stoppingLine } from "./dev-session.ts";
import { type ClientShown, clientLine, describe, devServerSource, type DevEvent, type DevServer, type Filter, filters, type InstanceStatus, type Log, type ServerStatus, type Session, stderrLevel } from "./dev-events.ts";
import { createNetwork, deployPlan, followRollout, rollbackProject, rolloutOf, versionsPlan } from "./deploy.ts";
import { firstTarget, NeedsChoice, NeedsSetup, writeTarget } from "./deploy-setup.ts";
import { DeployProgress } from "./deploy-progress.ts";
import * as DevTui from "./dev-tui/load.ts";
import type { Fix, Refusal } from "./dev-tui/run.ts";
import * as Editor from "./editor.ts";
import { rcon } from "./rcon.ts";
import { lineOf, printEach } from "./lines.ts";
import { devHost, InstanceRcon, rconFile, visibly } from "./host.ts";
import { exitNow, hangupStops, killOwned, launch, notePid, stopLeftover } from "./processes.ts";
import { developmentOf, projectMotd } from "./development.ts";
import { eachInstanceList, ensureFixed, replaceInstancesFlag } from "./instances.ts";
import { managerClient, refused } from "./minekube-api.ts";
import { home, javaExecutable } from "./installation.ts";
import { ensureEula, eulaMissing } from "./eula.ts";
import { preparedMinestom, preparedPaper, privateApi, rconOf, readProperties, runtimeData, serverPlatform } from "./server.ts";
import { Output } from "./output.ts";
import { commandApi, resolveApi } from "./apis.ts";
import { projectFor } from "./start.ts";
import { missingParts } from "./parts.ts";
import * as Project from "./project.ts";
import { listening } from "./relay.ts";
import { followSlot, inChosenSlot, slotFlag } from "./slot.ts";
import { status } from "./status.ts";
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

/** Where the project's fixed instances run, as `mk dev` set them up. */
interface DevInstances {
  readonly network: string;
  readonly api: string;
  readonly names: ReadonlyArray<string>;
  /** Where players join them: the slot's relay, in the local dev network. */
  readonly joins: Option.Option<string>;
  /** Deploys each build to them, in the local dev network. */
  readonly deploy: Option.Option<(built: { readonly name: string; readonly platform: string; readonly source: string }) => Effect.Effect<void>>;
}

/**
 * Ensures the project's fixed instances where it develops (`devInstances`), as `mk deploy` does in a target's network.
 * In the dev network at the local API it first lets the process host run them, and runs it (`devHost`), so they wake
 * when a player joins with no setup. A refusal is a warning: the bundles build and install all the same.
 */
const ensureDevInstances = Effect.fn("ensureDevInstances")(function* (config: Config, root: string, replace: boolean, eula: boolean, emit: (event: DevEvent) => void) {
  const fixed = config.instances ?? {};
  if (Record.isEmptyReadonlyRecord(fixed)) return Option.none<DevInstances>();
  const at = yield* devInstances(config);
  const { network } = at;
  const names = Record.keys(fixed);
  // In the network dev.join names, the API mk deploy would use (MINEKUBE_API, the project's, this build's); else the local one.
  let api = config.dev?.join === undefined
    ? yield* resolveApi(at.api)
    : yield* commandApi(Option.none(), { project: Option.fromUndefinedOr(config.api), fallback: "build" });
  const warn = (what: string) => (error: { readonly message: string }) => Console.error(`Warning: ${what} in ${network} at ${api}: ${error.message}`);
  if (network === devNetworkName && config.dev?.join === undefined) {
    const accepted = eula;
    const versions = (platform: "paper" | "minestom") =>
      Array.filter([config[platform]?.version, ...Array.map(Record.values(fixed), (instance) => (instance.platform === platform ? instance.version : undefined))], Predicate.isNotUndefined);
    const path = yield* Path.Path;
    const motd = yield* projectMotd({ project: path.basename(root), root });
    const local = yield* devHost({ motd, eula: accepted, versions: { paper: versions("paper"), minestom: versions("minestom") }, instances: names }).pipe(
      // What the local API, the relay and the process host say as they start and run is the host's.
      Effect.provideService(Console.Console, consoleOf("host", emit, [...names, "api", "relay", "host"])),
      Effect.asSome,
      Effect.catch((error) => Effect.as(warn("the process host does not run the instances")(error), Option.none())),
    );
    if (Option.isNone(local)) return Option.none<DevInstances>();
    api = local.value.api;
    // Development instances, which mk dev's host grants (`granted`): the developer, who mk is logged in as at the
    // project's API (MINEKUBE_API, else its api, else the local one), is an operator; a console; the login server
    // when asked. Their MOTD, `<project> · <branch>`, is the host's.
    const override = yield* EffectConfig.option(EffectConfig.String("MINEKUBE_API"));
    const account = yield* apiOf(config, override);
    const development = yield* developmentOf({ api: account, loginServer: config.dev?.loginServer === true });
    yield* ensureFixed(api, network, config, replace, development).pipe(Effect.catch(warn("the instances of vite.config.ts are not ensured")));
    const deploy = yield* deployToInstances(api, config, emit);
    // A relay of the slot that ran already (mk relay) takes players where the one mk dev starts would.
    const { relay } = yield* devAddresses;
    const joins = Option.orElse(local.value.joins, () => Option.some(localJoin(relay)));
    return Option.some<DevInstances>({ network, api, names, joins, deploy: Option.some(deploy) });
  }
  yield* ensureFixed(api, network, config, replace).pipe(Effect.catch(warn("the instances of vite.config.ts are not ensured")));
  return Option.some<DevInstances>({ network, api, names, joins: Option.none(), deploy: Option.none() });
});

/**
 * Deploys the project's server bundles to its fixed instances in the local dev network, as `mk deploy` deploys to a
 * target, so they run the game as a deployed server does: once each has built, and again on each build that changed
 * one. Each instance by its own label (`minekube.com/instance=<name>`); a running one swaps it in, players connected.
 */
const deployToInstances = Effect.fn("deployToInstances")(function* (api: string, config: Config, emit: (event: DevEvent) => void) {
  // A client of its own for each deploy: the admin token of the local API lasts 10 minutes, a session longer.
  const fresh = managerClient(api);
  const services = yield* Effect.context<Effect.Services<typeof fresh>>();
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
      const client = yield* Effect.provideContext(fresh, services);
      for (const instance of instances) {
        // A local API that hangs holds back only the instances, and says so, never the next save.
        const revision = yield* refused(client.admin.publish({
          payload: { network: devNetworkName, selector: `${instanceLabel}=${instance}`, bundles, message: "mk dev" },
        })).pipe(Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail({ message: `the API at ${api} did not answer within 30 s` }) }));
        revisionId = revision.id;
      }
      deployed = new Map(Array.map(bundles, (bundle) => [bundle.name, bundle.source] as const));
      emit({ _tag: "Deployed", bundles: Array.map(bundles, (bundle) => bundle.name), instances, revision: revisionId });
    }).pipe(Effect.catch((error) => Console.error(`Warning: the instances do not get this build: ${error.message}`))));
});

/**
 * The dev server for the project's game bundles, Paper or Minestom as `mk server` picks, in the background until
 * `mk dev` ends, unless one runs in this slot already (`mk server`), which then stays as it is, or `--server` or
 * `--minestom` name another. A Paper server starts once the Minecraft EULA is accepted. With `dev.loginServer` it is
 * the local API's login server, as `mk server --login-server` makes it.
 */
const devServer = Effect.fn("devServer")(function* (root: string, eula: boolean, targets: DevTargets, starting: Ref.Ref<boolean>) {
  const config = yield* Project.config(root);
  const addresses = yield* devAddresses;
  const port = config.dev?.port ?? addresses.server.port;
  const chosen = devServerPlatform({ config, targets, eula });
  if (Option.isNone(chosen)) return;
  const platform = chosen.value;
  const directory = yield* (platform === "minestom" ? defaultMinestom : defaultServer);
  // One a killed mk dev left running goes first: it would hold the port, an mk dev no longer there its owner.
  const leftover = yield* stopLeftover({ directory });
  if (Option.isSome(leftover)) yield* Console.error(`Stopped the dev server an mk dev that was killed left running (process ${leftover.value})`);
  if (yield* listening(port)) return;
  const join = Option.fromUndefinedOr(config.dev?.join);
  const loginServer = config.dev?.loginServer === true;
  // Public in the network dev.join names at the API mk deploy would use; private otherwise, at the project's API, or
  // the local one for the local API's login server.
  const api = Option.isSome(join)
    ? yield* commandApi(Option.none(), { project: Option.fromUndefinedOr(config.api), fallback: "build" })
    : yield* privateApi({ project: apiOf(config, Option.none()).pipe(Effect.flatMap(resolveApi)), loginServer });
  const java = yield* javaExecutable(Option.none());
  // Set up here, its steps done before mk dev prints more; then it runs in the background, and says when it stopped.
  const prepared = Effect.gen(function* () {
    const { run } = platform === "minestom" ? yield* preparedMinestom({ directory, java, join, api, relay: Option.none(), port, project: Option.some(config), loginServer, profile: config.profile?.ring === true, console: false }) : yield* preparedPaper({ directory, java, eula: true, join, api, relay: Option.none(), port, project: root, loginServer, profile: config.profile?.ring === true, console: false });
    return { run };
  });
  // Starting from here until it stops, which it says: `watchServers` tells it apart from one not running.
  yield* Ref.set(starting, true);
  yield* visibly("server", true, prepared.pipe(
    Effect.flatMap(({ run }) =>
      run.pipe(
        Effect.flatMap((code) => Console.error(`The dev server stopped (exit code ${code}); its log: ${directory}/logs/latest.log`)),
        Effect.catch((error) => Console.error(`The dev server stopped: ${error.message}`)),
        Effect.ensuring(Ref.set(starting, false)),
        Effect.forkScoped,
      )
    ),
  )).pipe(Effect.catch((error) => Effect.andThen(Ref.set(starting, false), Console.error(`The dev server does not run: ${error.message}`))));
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

/** Where players join while `mk dev` runs, and what each address is for, with the devtools at `devtools`. */
const describeJoins = Effect.fn("describeJoins")(function* (server: string, platforms: ReadonlyArray<string>, devtools: string) {
  const addresses = yield* devAddresses;
  const slot = yield* devSlot;
  const settings = yield* readProperties(server).pipe(Effect.option);
  const port = Option.getOrElse(Option.flatMapNullishOr(settings, (read) => read.get("server-port")), () => `${addresses.server.port}`);
  const lines = [
    ...(Array.contains(platforms, "paper") || Array.contains(platforms, "minestom")
      ? [`Join ${localJoin(Number(port))}, the dev server, or let mk client${slot === 0 ? "" : ` --slot ${slot}`} join it: each save swaps the new build in, players connected.`]
      : []),
    ...(Array.contains(platforms, "velocity") ? [`Velocity bundles run on the dev network's proxy: join ${localJoin(addresses.network.relay)} (mk server --network).`] : []),
    `Devtools: ${devtools}`,
    ...Array.map(missingParts(platforms), (part) => (part === "proxy" ? "No proxy code for your network yet: mk add proxy adds it." : "No game yet: mk add game adds one for Paper.")),
  ];
  yield* Console.log(Array.join(lines, "\n"));
});

const slotOrPortHint = "The dev slot (--slot, MINEKUBE_DEV_SLOT or dev.slot) picks the dev server, its ports and the devtools.";


/** The dev servers on this machine `mk dev` installs the project's bundles on, one for each platform it builds for. */
const devServersOf = Effect.fn("devServersOf")(function* (config: Config) {
  const addresses = yield* devAddresses;
  const platforms = new Set(Array.map(Record.values(config.bundles), (bundle) => bundle.platform));
  const servers: Array<DevServer> = [];
  if (platforms.has("paper")) servers.push({ name: "dev server", platform: "paper", address: localJoin(addresses.server.port), command: "mk server" });
  if (platforms.has("minestom")) servers.push({ name: "Minestom dev server", platform: "minestom", address: localJoin(addresses.server.port), command: "mk server" });
  if (platforms.has("velocity")) servers.push({ name: "dev network", platform: "velocity", address: localJoin(addresses.network.relay), command: "mk server --network" });
  return servers;
});

/**
 * Each dev server's status, told each time it changes: up and its players, starting (the Paper or Minestom server
 * `mk dev` started, while `starting` holds and it never answered yet), or not running.
 * It asks 127.0.0.1, not localhost: Bun tries ::1 and 127.0.0.1 for localhost and drops one half-open,
 * which Paper logs as a netty setsockopt stack trace on every ask.
 */
const watchServers = (servers: ReadonlyArray<DevServer>, emit: (event: DevEvent) => void, starting: Ref.Ref<boolean>) =>
  Effect.forEach(servers, (server) =>
    Effect.gen(function* () {
      const [, port = "0"] = String.split(server.address, ":");
      const host = "127.0.0.1";
      let last = "";
      let answered = false;
      while (true) {
        const answer = yield* status(host, Number(port)).pipe(Effect.timeout("2 seconds"), Effect.option);
        answered = answered || Option.isSome(answer);
        const started = server.platform !== "velocity" && !answered && (yield* Ref.get(starting));
        const event: ServerStatus = Option.match(answer, {
          onNone: () => ({ _tag: "ServerStatus", name: server.name, up: false, starting: started, players: 0, maxPlayers: 0 }),
          onSome: (value) => ({ _tag: "ServerStatus", name: server.name, up: true, starting: false, players: value.players, maxPlayers: value.maxPlayers }),
        });
        const key = `${event.up}/${event.starting}/${event.players}/${event.maxPlayers}`;
        if (key !== last) emit(event);
        last = key;
        yield* Effect.sleep("2 seconds");
      }
    }), { concurrency: "unbounded", discard: true });

/** Each fixed instance as the API shows it, told each time what a view shows of it changes. */
const watchInstances = (instances: DevInstances, emit: (event: DevEvent) => void) => {
  const last = new Map<string, string>();
  return eachInstanceList({ api: instances.api, network: instances.network, f: (list) =>
    Effect.sync(() => {
      for (const record of list.instances) {
        if (record._tag !== "Managed" || !Array.contains(instances.names, record.name)) continue;
        const event: InstanceStatus = {
          _tag: "InstanceStatus",
          name: record.name,
          phase: record.phase,
          desired: record.desired,
          ...(record.reason === undefined ? {} : { reason: record.reason }),
          players: record.member?.load.players ?? 0,
          maxPlayers: record.member?.load.maxPlayers ?? 0,
          bundles: record.bundles ?? [],
        };
        const key = Option.getOrElse(describe(event), () => "");
        if (last.get(record.name) !== key) emit(event);
        last.set(record.name, key);
      }
    }) }).pipe(
    // Watched anew well before the token it was opened with expires (10 minutes): each watch takes a new one.
    Effect.timeoutOption("8 minutes"),
    Effect.tapError((error) => Console.error(`Warning: mk dev does not see the instances of ${instances.network}: ${error.message}`)),
    Effect.retry(Schedule.spaced("5 seconds")),
    Effect.forever,
    Effect.ignore,
  );
};

/** A `Log` event of `from`. */
const log = (from: string, severity: Log["level"], text: string): DevEvent => ({ _tag: "Log", source: from, level: severity, text });

/** A function as `console.log` is, that tells each line as a `Log` event of `from` at `severity`. */
const lineTo = (from: string, emit: (event: DevEvent) => void, named: ReadonlyArray<string> = [], ofStderr: (text: string) => Log["level"] = stderrLevel) => (severity: Log["level"]) => (...args: ReadonlyArray<unknown>) => {
  const text = format(...args);
  // A line about one of `named` (`✓ main stopped (4.2 s)`) is that one's line.
  const about = /^✓ ([\w.-]+) stopped\b/u.exec(text)?.[1];
  const source = about !== undefined && Array.contains(named, about) ? about : from;
  // What goes to stderr is an error but for warnings and cargo's progress (`stderrLevel`).
  emit(log(source, severity === "error" ? ofStderr(text) : severity, text));
};

/**
 * A `Console` that tells each line as a `Log` event of `from`, or of the one of `named` it is about, instead of printing
 * it; a line for stderr at the level `ofStderr` gives it.
 */
const consoleOf = (from: string, emit: (event: DevEvent) => void, named: ReadonlyArray<string> = [], ofStderr: (text: string) => Log["level"] = stderrLevel): Console.Console => {
  const to = lineTo(from, emit, named, ofStderr);
  const nothing = () => undefined;
  return {
    assert: nothing, clear: nothing, count: nothing, countReset: nothing, group: nothing, groupCollapsed: nothing, groupEnd: nothing,
    time: nothing, timeEnd: nothing, timeLog: nothing,
    debug: to("info"), dir: to("info"), dirxml: to("info"), info: to("info"), log: to("info"), table: to("info"), trace: to("info"),
    warn: to("warn"), error: to("error"),
  };
};

/**
 * What prints through the global `console` while the scope is open (Vite, the project's core, anything else that is
 * not mk's own Effect code), as `build` lines instead of on the terminal.
 */
const captureConsole = (emit: (event: DevEvent) => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const original = { log: console.log, info: console.info, debug: console.debug, warn: console.warn, error: console.error };
      const build = lineTo("build", emit);
      console.log = build("info");
      console.info = build("info");
      console.debug = build("info");
      console.warn = build("warn");
      console.error = build("error");
      return original;
    }),
    (original) => Effect.sync(() => Object.assign(console, original)),
  );

/**
 * A line of a server's log without its time, and its level: `[12:00:00 WARN]: text` as Paper writes its console, and
 * `[12:00:00] [Server thread/WARN]: text` as it writes `logs/latest.log`.
 */
export const serverLine = ({ line, before }: { readonly line: string; readonly before: Log["level"] }): { readonly level: Log["level"]; readonly text: string } => {
  const match = /^\[\d\d:\d\d:\d\d(?: (\w+)\]|\] \[[^\]]*\/(\w+)\]): (.*)$/u.exec(line);
  if (match === null) return { level: before, text: line };
  const named = match[1] ?? match[2];
  const severity = named === "WARN" ? "warn" : named === "ERROR" || named === "FATAL" ? "error" : "info";
  return { level: severity, text: match[3] ?? "" };
};

/** A line of the relay's log (tracing's format) without its time, and its level. */
const relayLine = (line: string): { readonly level: Log["level"]; readonly text: string } => {
  const match = /^\S+Z\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+(.*)$/u.exec(line);
  if (match === null) return { level: "info", text: line };
  return { level: match[1] === "WARN" ? "warn" : match[1] === "ERROR" ? "error" : "info", text: match[2] ?? "" };
};

/**
 * Calls `each` with every line appended to `file` from now on, polling it: from its start again once it is replaced or
 * cut short, as a server's `logs/latest.log` is when it starts again. A file that is not there yet is waited for.
 */
const tail = (file: string, each: (line: string) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sizeOf = fs.stat(file).pipe(Effect.map((info) => Number(info.size)), Effect.orElseSucceed(() => 0));
    let offset = yield* sizeOf;
    let rest = "";
    const read = Effect.gen(function* () {
      const size = yield* sizeOf;
      if (size < offset) {
        offset = 0;
        rest = "";
      }
      if (size === offset) return;
      const text = yield* Effect.tryPromise({ try: () => Bun.file(file).slice(offset, size).text(), catch: () => "unreadable" as const }).pipe(Effect.orElseSucceed(() => ""));
      offset = size;
      const parts = String.split(`${rest}${text}`, "\n");
      rest = parts.pop() ?? "";
      for (const part of parts) {
        const line = String.trimEnd(Bun.stripANSI(part));
        if (line !== "") yield* each(line);
      }
    });
    // Once more as it ends: the last lines a server wrote as it stopped.
    return yield* Effect.forever(Effect.andThen(Effect.sleep("300 millis"), read)).pipe(Effect.ensuring(read));
  });

/** What the session remembers to tell a swap: when each bundle was last installed or deployed, and who is on. */
interface Seen {
  readonly installedAt: Map<string, number>;
  deployedAt: Option.Option<number>;
  readonly players: Map<string, number>;
}

/** The runtime's line when it starts a bundle's revision: `Installed tui-game (3f2a91c0)`, or `Reloaded …` for a swap. */
export const swapLine = /\b(Installed|Reloaded) ([\w.-]+) \(([0-9a-f]{8})\)/u;

/**
 * The log of the server `server` (an instance by its name, or the dev server) as `Log` lines of it, and its runtime's
 * swaps as `Swapped`, each with how long it took from the install or deploy and how many players stayed on.
 */
const serverLog = (server: string, file: string, seen: Seen, emit: (event: DevEvent) => void) => {
  let before: Log["level"] = "info";
  return tail(file, (raw) =>
    Effect.gen(function* () {
      const line = serverLine({ line: raw, before });
      before = line.level;
      const now = yield* Clock.currentTimeMillis;
      const swap = swapLine.exec(line.text);
      if (swap === null) return emit(log(server, line.level, line.text));
      const [, verb = "", bundle = "", revision = ""] = swap;
      const first = verb === "Installed";
      // A first start's time is the server's own start too: only a swap's says how fast the new build came in.
      const from = first ? Option.none() : server === devServerSource ? Option.fromUndefinedOr(seen.installedAt.get(bundle)) : seen.deployedAt;
      const millis = Option.filter(Option.map(from, (at) => now - at), (value) => value >= 0 && value < 120_000);
      emit({
        _tag: "Swapped",
        server,
        bundle,
        revision,
        first,
        players: seen.players.get(server) ?? 0,
        ...(Option.isSome(millis) ? { millis: millis.value } : {}),
      });
    }));
};

/** What `mk dev` takes. */
interface DevOptions {
  readonly root: string;
  readonly server: Option.Option<string>;
  readonly minestom: Option.Option<string>;
  readonly proxy: Option.Option<string>;
  readonly replaceInstances: boolean;
  /** Whether the Minecraft EULA is accepted for the Paper servers it starts: asked before the session starts. */
  readonly eula: boolean;
  /** Whether the project has Paper servers to start, so a missing EULA is worth saying. */
  readonly paper: boolean;
  /** Whether a person at a terminal opens its services: then they get names through portless; agents and pipes not. */
  readonly named: boolean;
}

/** What the session's runner holds of it: how to ask it to stop, and what it has seen. */
interface Control {
  readonly stop: Deferred.Deferred<void>;
  readonly seen: Seen;
}

const makeControl = Effect.map(Deferred.make<void>(), (stop): Control => ({
  stop,
  seen: { installedAt: new Map(), deployedAt: Option.none(), players: new Map() },
}));

/** The session, telling `tell` what happens, until `control.stop`; see `session`. */
const running = (options: DevOptions, control: Control, tell: (event: DevEvent) => void) =>
  Effect.gen(function* () {
    const seen = control.seen;
    const clock = yield* Clock.Clock;
    const emit = (event: DevEvent) => {
      if (event._tag === "Installed") seen.installedAt.set(event.name, clock.currentTimeMillisUnsafe());
      if (event._tag === "Deployed") seen.deployedAt = Option.some(clock.currentTimeMillisUnsafe());
      if (event._tag === "InstanceStatus") seen.players.set(event.name, event.players);
      if (event._tag === "ServerStatus") seen.players.set(devServerSource, event.players);
      tell(event);
    };
    yield* captureConsole(emit);
    const path = yield* Path.Path;
    const root = path.resolve(options.root);
    const config = yield* Project.config(root);
    const dirs = yield* directories;
    // Added first, so it runs last, once all the session started has stopped: the newest recording someone played
    // in, for the replay test.
    const since = yield* Clock.currentTimeMillis;
    const recordings = [
      path.join(Option.isSome(options.server) ? path.resolve(options.server.value) : dirs.server, runtimeData.paper, "recordings"),
      path.join(Option.isSome(options.minestom) ? path.resolve(options.minestom.value) : dirs.minestom, runtimeData.minestom, "recordings"),
      path.join(Option.isSome(options.proxy) ? path.resolve(options.proxy.value) : dirs.proxy, "plugins/minekube/recordings"),
    ];
    yield* Effect.addFinalizer(() => nameRecording(recordings, Record.keys(config.bundles), root, since).pipe(Effect.ignore));
    const servers = yield* devServersOf(config);
    const bundles = Array.map(Record.toEntries(config.bundles), ([name, bundle]) => ({ name, platform: bundle.platform }));
    const names = Record.keys(config.instances ?? {});
    const addresses = yield* devAddresses;
    // What a person opens, named through portless while the session lasts; agents, pipes and commands keep the loopback ports.
    const ports = { devtools: addresses.devtools, api: addresses.api, daemon: addresses.daemon };
    const urls = options.named ? yield* namedUrls({ project: path.basename(root), root, ports }) : loopbackUrls(ports);
    const base: Session = { _tag: "Session", project: path.basename(root), root, bundles, instances: names, servers, urls };
    emit(base);
    // The types of the versions the project names, so the editor and `bun run check` see what its servers run.
    yield* projectTypes(root);
    // The agent's devtools are this slot's.
    yield* followSlot(root);
    const minekubeHome = yield* home;
    // The logs of all the local dev network runs: each instance's server, the API, the relay. Followed from before
    // they start until after they stopped, so what they say as they stop shows too.
    for (const name of names) yield* Effect.forkScoped(serverLog(name, path.join(dirs.instances, devNetworkName, name, "console.log"), seen, emit));
    yield* Effect.forkScoped(tail(path.join(minekubeHome, "logs", `api-${addresses.api}.log`), (line) => Effect.sync(() => emit(log("api", /\berror\b/iu.test(line) ? "error" : "info", line)))));
    const serverDirectory = Option.isSome(options.server) ? path.resolve(options.server.value) : dirs.server;
    // The dev server's log: Paper's own, or the one mk keeps of Minestom's output.
    const minestomDirectory = Option.isSome(options.minestom) ? path.resolve(options.minestom.value) : dirs.minestom;
    const devServerDirectory = Array.some(servers, (server) => server.platform === "paper")
      ? Option.some(serverDirectory)
      : Array.some(servers, (server) => server.platform === "minestom") ? Option.some(minestomDirectory) : Option.none<string>();
    if (Option.isSome(devServerDirectory)) yield* Effect.forkScoped(serverLog(devServerSource, path.join(devServerDirectory.value, "logs", "latest.log"), seen, emit));
    yield* Effect.forkScoped(tail(path.join(dirs.relay, "relay.log"), (line) => Effect.sync(() => {
      const parsed = relayLine(line);
      emit(log("relay", parsed.level, parsed.text));
    })));
    if (options.paper && !options.eula) emit(log("dev", "warn", eulaMissing));
    const instances = yield* ensureDevInstances(config, root, options.replaceInstances, options.eula, emit);
    // The dev server for the game bundles, unless they go to a folder of the flags'.
    const devServerStarting = yield* Ref.make(false);
    yield* devServer(root, options.eula, options, devServerStarting).pipe(Effect.provideService(Console.Console, consoleOf("server", emit)));
    if (Option.isSome(instances)) {
      const { network, api, joins } = instances.value;
      emit({ ...base, network, api, ...(Option.isSome(joins) ? { joins: joins.value } : {}) });
      if (Option.isSome(instances.value.deploy)) yield* Effect.forkScoped(watchInstances(instances.value, emit));
    }
    const platforms = Array.map(bundles, (bundle) => bundle.platform);
    yield* describeJoins(Array.contains(platforms, "paper") ? serverDirectory : dirs.minestom, platforms, urls.devtools);
    yield* Effect.forkScoped(watchServers(servers, emit, devServerStarting));
    const deploy = Option.flatMap(instances, (value) => value.deploy);
    const context = yield* Effect.context<never>();
    const report = (value: unknown) =>
      emit(Option.getOrElse(Schema.decodeUnknownOption(DevReport)(value), () => log("dev", "warn", "The project's @minekube/vite reported what this mk does not know: update one of them")));
    const building = Project.dev(root, {
      server: serverDirectory,
      minestom: minestomDirectory,
      proxy: Option.isSome(options.proxy) ? path.resolve(options.proxy.value) : dirs.proxy,
      clients: dirs.clients,
    }, Option.match(deploy, { onNone: () => undefined, onSome: (onBuilt) => (built) => Effect.runPromiseWith(context)(onBuilt(built)) }), report);
    yield* building;
  }).pipe(
    // Until asked to stop, also while it sets up: then all it started stops, in this scope, each part telling as it goes.
    (body) => Effect.raceFirst(body, Deferred.await(control.stop)),
    Effect.scoped,
    Effect.provideService(Console.Console, consoleOf("dev", tell, ["api", "relay", "host"])));

type Develop = ReturnType<typeof running>;

/**
 * The dev session as a stream of what it tells: generates the types, ensures the fixed instances (with the local API,
 * relay and process host they need), then builds and installs the bundles on every save, with the logs of every server
 * and service it runs, until the stream is interrupted, which stops all it started. Whatever prints meanwhile comes as
 * `Log` events, never on the terminal.
 */
const session = (options: DevOptions, control: Control) =>
  Stream.callback<DevEvent, Effect.Error<Develop>, Effect.Services<Develop>>((queue) =>
    running(options, control, (event) => void Queue.offerUnsafe(queue, event)).pipe(
      // Steps (a type generation, the dev server's setup) as lines of the session, never a spinner over it.
      Effect.updateService(Output, (output) => ({ ...output, interactive: false, color: false })),
      Effect.andThen(Queue.end(queue)),
    )
  );

/** Where the Games docs for local development are. */
const docsUrl = "https://minekube.com/games/local-development/";

/** Opens `page` in the browser: that it did, or where to open it. */
const opened = (page: string) =>
  Effect.gen(function* () {
    // Handed over, as the editor is: xdg-open may become the browser, which no stop of mk dev may reach.
    const command: readonly [string, ...Array<string>] = process.platform === "darwin" ? ["open", page] : process.platform === "win32" ? ["cmd", "/c", "start", "", page] : ["xdg-open", page];
    const code = yield* launch({ command, peek: "5 seconds" });
    return Option.match(code, { onNone: () => `Opening ${page}`, onSome: (exit) => (exit === 0 ? `Opened ${page}` : `Open ${page} in a browser`) });
  }).pipe(Effect.orElseSucceed(() => `Open ${page} in a browser`));

/** Opens the page at `url` in the browser, as a line of `label`: that it did, or where to open it. */
const browse = <E extends { readonly message: string }, R>(url: Effect.Effect<string, E, R>, label: string) =>
  Stream.unwrap(Effect.map(url, (page) => Stream.fromEffect(Effect.map(opened(page), (text) => log(label, "info", text)))))
    .pipe(Stream.catch((error) => Stream.make(log(label, "error", error.message))));

/** What marks the daemon `c` starts, in the command line ps shows: mk's script and `daemon`. */
const daemonMarker = () => `${Option.getOrElse(Option.fromUndefinedOr(process.argv[1]), () => "mk")} daemon`;

/** `mk` itself, as this process runs it: Bun and the script, the checkout's `cli.ts` or a release's bundle. */
const mk = (args: ReadonlyArray<string>) => [process.execPath, ...Array.filter([process.argv[1]], Predicate.isNotUndefined), ...args] as const;

/**
 * `mk <args>` in `cwd`, each line it prints as a `Log` event of `label`, until it exits or the stream ends. With
 * `pidIn`, its pid is noted there, for the next mk dev to stop it should this one be killed outright.
 */
const mkLines = (label: string, args: ReadonlyArray<string>, cwd: string, pidIn?: string): Stream.Stream<DevEvent, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Stream.unwrap(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const [command, ...rest] = mk(args);
    // In mk dev's process group: a terminal that closes, or a forced stop, ends it with mk dev.
    const handle = yield* spawner.spawn(ChildProcess.make(command, rest, { cwd, stdin: "ignore", detached: false, env: { NO_COLOR: "1" }, extendEnv: true }));
    if (pidIn !== undefined) yield* notePid({ directory: pidIn, pid: handle.pid });
    const lines = handle.all.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.map((text) => log(label, /\b(error|failed|cannot|can't)\b/iu.test(text) ? "error" : "info", text)),
    );
    const exited = Stream.fromEffect(Effect.map(handle.exitCode, (code) => log(label, code === 0 ? "info" : "error", `mk ${Array.join(args, " ")} exited with code ${code}`)));
    return Stream.concat(lines, exited);
  })).pipe(Stream.catch((error) => Stream.make(log(label, "error", error.message))));

/** How long mk dev follows a rollout before it says which servers still swap the version in. */
const rolloutWithin = "90 seconds";

/** What an error says: its `reason`, where it has one, else its message. */
const whyOf = (error: { readonly message: string }) => ("reason" in error && typeof error.reason === "string" ? error.reason : error.message);

/**
 * A line of a deploy that went to stderr, where mk's notes go too ("Minekube API: …", and with `--json` every line but
 * the steps): info, unless it says it is an error or a warning.
 */
const deployLevel = (line: string): Log["level"] =>
  String.startsWith("Error: ")(line) ? "error" : String.startsWith("Warning: ")(line) ? "warn" : "info";

/** Why a deploy or a rollback stopped, as its last step. */
const failedStep = (text: string): DeployProgress => ({ _tag: "DeployProgress", target: "the target", step: "failed", text });

/**
 * What `run` tells its `progress` as events, and what it prints as `deploy` lines, until it ends; why it failed,
 * if it did, as its last step.
 */
const releaseSteps = <E extends { readonly message: string }, R>(run: (progress: (step: DeployProgress) => Effect.Effect<void>) => Effect.Effect<unknown, E, R>) =>
  Stream.callback<DevEvent, never, R>((queue) => {
    const emit = (event: DevEvent) => void Queue.offerUnsafe(queue, event);
    return run((step) => Effect.sync(() => emit(step))).pipe(
      Effect.provideService(Console.Console, consoleOf("deploy", emit, [], deployLevel)),
      Effect.catchCause((cause) => Effect.sync(() => emit(failedStep(Option.match(Cause.findErrorOption(cause), { onNone: () => Cause.pretty(cause), onSome: (error) => error.message }))))),
      Effect.andThen(Queue.end(queue)),
    );
  });

/** Why `d` cannot deploy, for the view: the fix the setup panel offers, else in words. */
const refusalOf = (error: { readonly message: string }): Refusal =>
  Schema.is(NeedsSetup)(error) || Schema.is(NeedsChoice)(error) ? error : whyOf(error);

/**
 * The fix the setup panel offered: the network created as the logged-in account where `create`, the target written
 * to `vite.config.ts` where `write`, each said as a deploy line; then what `d` deploys to the target.
 */
const setUp = (root: string, fix: Fix) =>
  Effect.gen(function* () {
    if (fix.create) {
      const { created, hosting } = yield* createNetwork(fix.api, fix.network);
      if (created) yield* Console.error(`Created your network ${fix.network} at ${fix.api}`);
      // The API's words, as mk network create prints them: free hosting, or why there is none.
      if (Option.isSome(hosting)) yield* Console.error(hosting.value);
    }
    if (fix.write) {
      yield* writeTarget(root, { name: fix.target, network: fix.network, selector: firstTarget.selector });
      yield* Console.error(`Wrote target ${fix.target} to vite.config.ts: every server of ${fix.network}`);
    }
    return yield* deployPlan(root, Option.some(fix.target));
  });

/**
 * `d` once its dialog showed what goes and what leaves: `mk deploy <target> --json --yes` in `root`, a process of its own
 * so its build never shares mk dev's Vite and environment, its steps read as `DeployProgress` and its other lines as
 * `deploy` lines; then the rollout of the version, followed here.
 */
const deployed = (root: string, target: string) =>
  Stream.unwrap(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const [command, ...rest] = mk(["deploy", target, "--json", "--yes"]);
    // In mk dev's process group: a terminal that closes, or a forced stop, ends it with mk dev.
    const handle = yield* spawner.spawn(ChildProcess.make(command, rest, { cwd: root, stdin: "ignore", detached: false, env: { NO_COLOR: "1" }, extendEnv: true }));
    const version = yield* Ref.make(Option.none<string>());
    const why = yield* Ref.make(Option.none<string>());
    const decode = Schema.decodeUnknownOption(Schema.fromJsonString(DeployProgress));
    const out = handle.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.mapEffect((line) =>
        Option.match(decode(line), {
          onNone: () => Effect.succeed<DevEvent>(log("deploy", "info", line)),
          onSome: (step) => Effect.as(step.step === "deployed" ? Ref.set(version, Option.fromUndefinedOr(step.version)) : Effect.void, step),
        })
      ),
    );
    const err = handle.stderr.pipe(
      Stream.decodeText,
      Stream.splitLines,
      // The error mk prints as it fails is the step that failed.
      Stream.tap((line) => (String.startsWith("Error: ")(line) ? Ref.set(why, Option.some(String.slice(line, 7))) : Effect.void)),
      Stream.filter((line) => !String.startsWith("Error: ")(line)),
      Stream.map((line) => log("deploy", deployLevel(line), line)),
    );
    const after = Stream.unwrap(Effect.gen(function* () {
      const code = yield* handle.exitCode;
      const went = yield* Ref.get(version);
      if (code === 0 && Option.isSome(went)) return releaseSteps((progress) => rolloutOf({ root, version: went.value, within: rolloutWithin, progress }));
      const said = yield* Ref.get(why);
      return Stream.make(failedStep(Option.getOrElse(said, () => `mk deploy exited with code ${code}`)));
    }));
    return Stream.concat(Stream.merge(out, err), after);
  })).pipe(Stream.catch((error) => Stream.make(failedStep(error.message))));

/** `steps`, a swap that follows a version they deployed or rolled back to timed from it, as mk dev's own deploys are. */
const timesSwaps = <R>(steps: Stream.Stream<DevEvent, never, R>, seen: Seen) =>
  Stream.tap(steps, (event) =>
    event._tag === "DeployProgress" && (event.step === "deployed" || event.step === "rolledBack")
      ? Effect.map(Clock.currentTimeMillis, (now) => {
        seen.deployedAt = Option.some(now);
      })
      : Effect.void);

/** The project's target back to `version`, in this process (no build), then its rollout. */
const rolledBack = (root: string, version: string) =>
  releaseSteps((progress) =>
    Effect.gen(function* () {
      const back = yield* rollbackProject({ root, version, progress });
      yield* followRollout({ api: back.api, target: back.target, name: back.name, version: back.version, joins: back.joins, within: rolloutWithin, progress });
    })
  );

/**
 * `mk daemon` in `cwd` until the scope closes, its pid noted in `pidIn`, its output in `log` rather than the lines: the
 * clients it runs say everything there again, which `mk client` streams already.
 */
const daemonLogged = ({ cwd, pidIn, log: file }: { readonly cwd: string; readonly pidIn: string; readonly log: string }) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    const [command, ...rest] = mk(["daemon"]);
    // In mk dev's process group: a terminal that closes, or a forced stop, ends it with mk dev.
    const handle = yield* spawner.spawn(ChildProcess.make(command, rest, { cwd, stdin: "ignore", detached: false, env: { NO_COLOR: "1" }, extendEnv: true }));
    yield* notePid({ directory: pidIn, pid: handle.pid });
    yield* Stream.run(handle.all, fs.sink(file, { flag: "a" })).pipe(Effect.catch(() => Stream.runDrain(handle.all)));
    yield* handle.exitCode;
  })).pipe(Effect.ignore);

/**
 * A client's lines as they show (`clientLine`): Minecraft's by their own level, its routine ones only in `all`, and a
 * line that goes on the one before as that one.
 */
const clientLines = <E, R>(lines: Stream.Stream<DevEvent, E, R>) =>
  lines.pipe(Stream.mapAccum((): ClientShown => ({ level: "info", detail: false }), (previous, event): readonly [ClientShown, ReadonlyArray<DevEvent>] => {
    if (event._tag !== "Log") return [previous, [event]];
    const shown = clientLine({ text: event.text, fallback: event.level, previous });
    const { detail: _, ...rest } = event;
    return [shown, [{ ...rest, level: shown.level, ...(shown.detail ? { detail: true } : {}) }]];
  }));

/**
 * What `c` shows: the client's lines (`clientLines`), until the client exits. A daemon it needs is started first
 * (`startDaemon`), in a scope of its own that outlives the client, and none of the daemon's lines are among them.
 */
export const clientRun = <E, R, R2>({ name, daemonRuns, startDaemon, daemonUp, client, daemonLog }: {
  readonly name: string;
  readonly daemonRuns: boolean;
  readonly startDaemon: Effect.Effect<unknown, never, R2>;
  readonly daemonUp: Effect.Effect<boolean, never, R2>;
  readonly client: Stream.Stream<DevEvent, E, R>;
  readonly daemonLog: string;
}) =>
  Stream.concat(
    Stream.make<ReadonlyArray<DevEvent>>({ _tag: "ClientStatus", name, state: "Starting" }),
    Stream.concat(
      Stream.unwrap(Effect.gen(function* () {
        if (!daemonRuns) yield* startDaemon;
        if (!(yield* daemonUp)) return Stream.make<ReadonlyArray<DevEvent>>(log("client", "error", `The daemon did not start within 2 minutes; see ${daemonLog}`));
        return clientLines(client);
      })),
      Stream.make<ReadonlyArray<DevEvent>>({ _tag: "ClientStatus", name, state: "Exited" }),
    ),
  );

/** Waits until something listens on `port`, for at most 2 minutes. */
const listeningWithin = (port: number) =>
  listening(port).pipe(
    Effect.flatMap((up) => (up ? Effect.void : Effect.fail("not yet" as const))),
    Effect.retry(Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "2 minutes" }))),
    Effect.option,
  );

/** The folder on a dev server where `mk dev` installs a bundle of `platform`, if it installs one there. */
const installFolder = (platform: string, servers: { readonly server: string; readonly minestom: string; readonly proxy: string }) =>
  platform === "paper"
    ? Option.some(gamesFolder(servers.server))
    : platform === "minestom"
    ? Option.some(minestomBundlesFolder(servers.minestom))
    : platform === "velocity"
    ? Option.some(proxyBundlesFolder(servers.proxy))
    : Option.none<string>();

/**
 * `r`: starts the newest build fresh, its state gone. On the dev servers its file goes and comes back, which the
 * runtime takes as an uninstall and an install; each fixed instance in the local dev network restarts, its world kept
 * on its volume, its players disconnected.
 */
const reload = (current: Option.Option<Session>, servers: { readonly server: string; readonly minestom: string; readonly proxy: string }) =>
  Stream.unwrap(Effect.gen(function* () {
    if (Option.isNone(current)) return Stream.make(log("dev", "warn", "Nothing to reload yet: the session is still starting"));
    const session = current.value;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let reinstalled = 0;
    for (const bundle of session.bundles) {
      const folder = installFolder(bundle.platform, servers);
      if (Option.isNone(folder)) continue;
      const file = path.join(folder.value, `${bundle.name}.js`);
      const source = yield* fs.readFileString(file).pipe(Effect.option);
      if (Option.isNone(source)) continue;
      yield* fs.remove(file);
      // The runtimes look every 250 ms: long enough for them to see it gone.
      yield* Effect.sleep("750 millis");
      yield* fs.writeFileString(file, source.value);
      reinstalled += 1;
    }
    const restarts = session.network === devNetworkName
      ? Array.map(session.instances, (name) =>
        Stream.concat(
          mkLines(name, ["instances", "stop", name, "--network", devNetworkName, "--force"], session.root),
          mkLines(name, ["instances", "start", name, "--network", devNetworkName], session.root),
        ))
      : [];
    const told = log("dev", "info", reinstalled === 0 ? "No dev server holds a build to reload" : `Reloaded ${reinstalled} ${reinstalled === 1 ? "bundle" : "bundles"} on the dev servers`);
    return Stream.concat(Stream.make(told), Stream.mergeAll(restarts, { concurrency: "unbounded" }));
  })).pipe(Stream.catch((error) => Stream.make(log("dev", "error", `Reloading: ${error.message}`))));

/**
 * What the keys of the full-screen view start, but `d` and `v`, which have dialogs of their own. `session` is mk dev's
 * own scope: what a key starts to last as long as mk dev (the daemon) runs in it, not in the key's.
 */
const keyActions = (
  root: string,
  servers: { readonly server: string; readonly minestom: string; readonly proxy: string },
  session: Scope.Scope,
): ReadonlyArray<Action<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>> => [
  {
    key: "c",
    starting: "Starting a Minecraft client that joins the session (mk client), its window shown",
    // Runs as long as the client: once it exits (its window closed), `c` starts another.
    run: (current) =>
      Stream.unwrap(Effect.gen(function* () {
        const shown = Option.getOrUndefined(current);
        const server = shown?.joins ?? shown?.servers[0]?.address;
        if (server === undefined) return Stream.make(log("client", "warn", "Nothing to join yet: the session is still starting"));
        const { daemon } = yield* devAddresses;
        const path = yield* Path.Path;
        const minekubeHome = yield* home;
        const daemonLog = path.join(minekubeHome, "logs", `daemon-${daemon}.log`);
        // The client runs in the daemon of this slot: started here when none runs, and stopped with mk dev, not with
        // the client.
        const daemonRuns = yield* listening(daemon);
        const { clients } = yield* directories;
        yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeDirectory(clients, { recursive: true }));
        return clientRun({
          name: "Dev",
          daemonRuns,
          startDaemon: Effect.forkIn(daemonLogged({ cwd: root, pidIn: clients, log: daemonLog }), session),
          daemonUp: Effect.map(listeningWithin(daemon), Option.isSome),
          client: mkLines("client", ["client", "--name", "Dev", "--server", server, "--show-window"], root),
          daemonLog,
        });
      })).pipe(Stream.catch((error) => Stream.make(log("client", "error", error.message)))),
  },
  {
    key: "p",
    starting: "Profiling the dev server for 15 s (mk profile run): do what you want to measure now",
    // Through the daemon of the slot, started here when none runs and stopped with mk dev, as for `c`.
    run: () =>
      Stream.unwrap(Effect.gen(function* () {
        const { daemon } = yield* devAddresses;
        const path = yield* Path.Path;
        const minekubeHome = yield* home;
        const daemonLog = path.join(minekubeHome, "logs", `daemon-${daemon}.log`);
        const { clients } = yield* directories;
        yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeDirectory(clients, { recursive: true }));
        const daemonRuns = yield* listening(daemon);
        if (!daemonRuns) yield* Effect.forkIn(daemonLogged({ cwd: root, pidIn: clients, log: daemonLog }), session);
        const up = yield* listeningWithin(daemon);
        if (Option.isNone(up)) return Stream.make(log("profile", "error", `The daemon did not start within 2 minutes; see ${daemonLog}`));
        return mkLines("profile", ["profile", "run"], root);
      })).pipe(Stream.catch((error) => Stream.make(log("profile", "error", error.message)))),
  },
  {
    key: "r",
    starting: "Reloading: the newest build starts fresh on the dev servers, and the instances restart",
    run: (current) => reload(current, servers),
  },
  { key: "o", starting: `Opening ${docsUrl}`, run: () => browse(Effect.succeed(docsUrl), "docs") },
  {
    key: "t",
    starting: "Opening the devtools: the bundles' state and recordings, live",
    run: (current) =>
      browse(Effect.map(devAddresses, (addresses) => Option.getOrElse(Option.flatMapNullishOr(current, (session) => session.urls?.devtools), () => localUrl(addresses.devtools))), "dev"),
  },
];

/**
 * The plain lines, for a pipe or a coding agent, until the session ends. SIGINT or SIGTERM asks it to stop: its lines
 * go on as each part stops; a second one forces it, as a second Ctrl-C does at a terminal; a third ends mk at once.
 */
const printUntilStopped = <E, R, R2>(events: Stream.Stream<DevEvent, E, R>, filter: Filter, stopping: Stopping<R2>) =>
  Effect.gen(function* () {
    // Color only where asked (FORCE_COLOR): a pipe or an agent reads it plain.
    const { color } = yield* Output;
    const print = printEach({ filter, color });
    const context = yield* Effect.context<R2>();
    let signals = 0;
    const force = Effect.gen(function* () {
      const why = yield* stopping.force;
      yield* print(log("dev", "warn", why));
      if (runner !== undefined) yield* Fiber.interrupt(runner);
    });
    // A third one ends mk at once, whatever the forced stop still waits for.
    const onSignal = () => {
      signals += 1;
      if (signals === 2) Effect.runForkWith(context)(force);
      if (signals >= 3) Effect.runForkWith(context)(exitNow(130));
    };
    // Not interrupted with this fiber, as runMain does on the first signal: it stops as asked instead. Started and
    // joined at once, so no signal falls in between.
    let runner: Fiber.Fiber<void, E> | undefined;
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const started = yield* Effect.forkDetach(Stream.runForEach(events, print));
        runner = started;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            process.on("SIGINT", onSignal);
            process.on("SIGTERM", onSignal);
          }),
          () => Effect.sync(() => {
            process.off("SIGINT", onSignal);
            process.off("SIGTERM", onSignal);
          }),
        );
        return yield* restore(Fiber.join(started)).pipe(Effect.onInterrupt(() =>
          Effect.gen(function* () {
            yield* print(log("dev", "warn", stoppingLine));
            yield* stopping.request;
            yield* Fiber.await(started);
            yield* print(log("dev", "info", "Stopped what mk dev started."));
          })
        ));
      })
    );
  });

/** Paper's colors and formats (`§a`), which a console answer may carry. */
const unformatted = String.replace(/§[0-9a-fk-or]/giu, "");

/**
 * The console: sends `command` to `target` over its RCON, the dev server's (`server`) as `mk server exec` does, or
 * that of an instance the process host runs in the local dev network. Its answer, or why it went nowhere.
 */
export const consoleSend = ({ servers, current }: { readonly servers: { readonly server: string }; readonly current: () => Option.Option<Session> }) => (target: string, command: string) =>
  Effect.gen(function* () {
    if (target === devServerSource) {
      const rconTarget = yield* rconOf(servers.server);
      const answer = yield* rcon(rconTarget, command);
      return unformatted(answer);
    }
    const session = current();
    const network = Option.flatMapNullishOr(session, (value) => value.network);
    if (Option.isNone(network) || network.value !== devNetworkName) {
      return yield* Effect.fail(`${target} runs in ${Option.getOrElse(network, () => "no network")}, not on this machine: its console is not here`);
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dirs = yield* directories;
    const text = yield* fs.readFileString(path.join(dirs.instances, network.value, target, rconFile)).pipe(
      Effect.mapError(() => `${target} has no console: a Minestom server has no RCON, and a Paper server gets one when the process host starts it`),
    );
    const settings = yield* Schema.decodeEffect(Schema.fromJsonString(InstanceRcon))(text);
    const answer = yield* rcon({ host: "127.0.0.1", port: settings.port, password: settings.password }, command);
    return unformatted(answer);
  }).pipe(Effect.mapError((error) => (typeof error === "string" ? error : `${target}: ${error.message}`)));

/** Where `mk dev` installs each platform's bundles: the flags' folders, else the dev servers of this slot. */
export interface DevTargets {
  readonly server: Option.Option<string>;
  readonly minestom: Option.Option<string>;
  readonly proxy: Option.Option<string>;
}

/** How `mk dev` shows its session: which lines, and whether plain where a person would get the full-screen view. */
interface Showing {
  readonly logs: Filter;
  readonly plain: boolean;
}

/** `mk dev` of the project in `root`, in the dev slot `slot` picks, until stopped: as `mk dev` shows it by default. */
export const develop = Effect.fn("develop")(function* (
  root: string,
  options: DevTargets & { readonly replaceInstances: boolean; readonly eula: boolean; readonly slot: Option.Option<number> } & Partial<Showing>,
) {
  const project = yield* Project.config(root);
  yield* inChosenSlot(options.slot, Option.some(project))(devSession({
    root,
    server: options.server,
    minestom: options.minestom,
    proxy: options.proxy,
    replaceInstances: options.replaceInstances,
    eula: options.eula,
    logs: options.logs ?? "default",
    plain: options.plain ?? false,
  }, project));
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
  logs: Flag.Literals("logs", filters).pipe(Flag.withDefault("default" as Filter), Flag.withDescription(
    "Which plain lines show (--plain, a pipe, a coding agent): default (all but the API's, the relay's and the process host's routine lines), all, server (the instances and the dev server) or build. The full-screen view has a tab for each source instead.",
  )),
  plain: Flag.Boolean("plain").pipe(Flag.withDefault(false), Flag.withDescription("Print the session as plain lines, as for a pipe or a coding agent, in place of the full-screen view: in color only with FORCE_COLOR.")),
  slot: slotFlag,
  init: Flag.Boolean("init").pipe(Flag.withDefault(false), Flag.withDescription(
    "Without a project in the folder, create a game there first, as mk init does, without asking: the folder must be new or empty.",
  )),
}, ({ root, init, ...options }) =>
  Effect.gen(function* () {
    const project = yield* projectFor({ root, init });
    yield* develop(project, options);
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
      "A person at a terminal gets a full-screen view: each part's state, what to do next, and the log with a tab for each source; its keys: c a client, p a profile of the dev server, r reload, " +
      "d deploy (it asks first, then follows the rollout), v the versions and a rollback, / a server console, ←→ the log's tabs, f find, ! only errors, e the editor, " +
      "t the devtools, o the docs, y copy the join address, ? every key, x quit. A coding agent, a pipe and --plain get what each part says as lines with its name in front: " +
      "build, dev, server (the dev server's log), each instance's log by its name, api, relay and host; a swap as one line. " +
      "Ctrl-C stops what it started, each part saying when it has; a second Ctrl-C forces it, a third ends mk at once.\n\n" +
      "When it stops, it names the newest recording someone played in. " + slotOrPortHint + "\n\n" +
      "Without a project in the folder, mk asks a person for a name and a folder and creates a game there, as mk init does; --init creates it in the folder named, new or empty, without asking.",
  ),
  Command.withExamples([
    { command: "mk dev", description: "Develop the project here, with the dev server; without a project, create one" },
    { command: "mk dev ../my-game", description: "Develop another project" },
    { command: "mk dev --init my-game", description: "Create the game my-game, then develop it" },
    { command: "mk dev --plain --logs server", description: "Print only the servers' logs, as plain lines" },
  ]),
);

/** `mk dev` in its slot: the EULA asked first, then the session, in the full-screen view or as plain lines. */
const devSession = (options: Omit<DevOptions, "paper" | "named"> & Showing, project: Config) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const dirs = yield* directories;
    const root = path.resolve(options.root);
    // The daemon a killed mk dev's `c` started goes first, with its clients: nothing else would stop it.
    const daemon = yield* stopLeftover({ directory: dirs.clients, marker: daemonMarker(), within: "10 seconds" });
    if (Option.isSome(daemon)) yield* Console.error(`Stopped the daemon a killed mk dev left running (process ${daemon.value})`);
    const servers = {
      server: Option.isSome(options.server) ? path.resolve(options.server.value) : dirs.server,
      minestom: Option.isSome(options.minestom) ? path.resolve(options.minestom.value) : dirs.minestom,
      proxy: Option.isSome(options.proxy) ? path.resolve(options.proxy.value) : dirs.proxy,
    };
    // The Minecraft EULA once for every Paper server mk dev starts, the dev server's and the fixed instances': asked
    // here, before the session has the terminal.
    const paper = Array.some(Record.values(project.bundles), (bundle) => bundle.platform === "paper") ||
      Array.some(Record.values(project.instances ?? {}), (instance) => instance.platform === "paper");
    const eula = paper && ((yield* devServerAccepted) || (yield* ensureEula(options.eula)));
    yield* hangupStops;
    const shown = yield* presentation(options);
    const control = yield* makeControl;
    const events = session({ ...options, eula, paper, named: shown.view === "tui" }, control);
    const stopping: Stopping<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> = {
      request: Deferred.succeed(control.stop, undefined).pipe(Effect.asVoid),
      force: killOwned,
    };
    if (shown.view === "plain") return yield* printUntilStopped(events, options.logs, stopping);
    // Color as mk prints it: NO_COLOR, TERM=dumb and FORCE_COLOR count.
    const { color } = yield* Output;
    const scope = yield* Scope.Scope;
    const actions = keyActions(root, servers, scope);
    // The editor `e` opens, found once: never for an agent, which gets no keys.
    const found = yield* Editor.detect;
    let latest = Option.none<Session>();
    const watched = Stream.tap(events, (event) => Effect.sync(() => {
      if (event._tag === "Session") latest = Option.some(event);
    }));
    const send = consoleSend({ servers, current: () => latest });
    const open = (editor: Editor.Editor) => Editor.open({ editor, folder: root });
    // Where OpenTUI cannot load or take the terminal, the plain lines show the session, saying why once.
    const inLines = (unavailable: DevTui.TuiUnavailable) =>
      Effect.andThen(Console.error(`mk dev: ${unavailable.reason}; showing lines`), printUntilStopped(watched, options.logs, stopping));
    const tui = yield* Effect.result(DevTui.load);
    if (tui._tag === "Failure") return yield* inLines(tui.failure);
    const entry = Array.head(Record.values(project.bundles)).pipe(Option.map((bundle) => bundle.entry));
    // What reading the plan or the versions prints, as deploy lines in the view.
    const side = yield* Queue.unbounded<DevEvent>();
    const deployConsole = consoleOf("deploy", (event) => void Queue.offerUnsafe(side, event), [], deployLevel);
    const told = yield* tui.success.run(Stream.merge(watched, Stream.fromQueue(side), { haltStrategy: "left" }), {
      actions,
      stopping,
      send,
      plan: (target: string | null) => deployPlan(root, Option.fromNullOr(target)).pipe(Effect.provideService(Console.Console, deployConsole), Effect.mapError(refusalOf)),
      setUp: (fix: Fix) => setUp(root, fix).pipe(Effect.provideService(Console.Console, deployConsole), Effect.mapError(refusalOf)),
      deploy: (target: string) => timesSwaps(deployed(root, target), control.seen),
      open: opened,
      versions: versionsPlan(root).pipe(Effect.provideService(Console.Console, deployConsole), Effect.mapError(whyOf)),
      rollback: (version) => timesSwaps(rolledBack(root, version), control.seen),
      editor: { found, open, remember: Editor.remember, terminal: yield* Editor.inTerminal },
      root,
      entry,
    }).pipe(Effect.catchTag("TuiUnavailable", (unavailable) => Effect.as(inLines(unavailable), [])));
    // What stopping told, kept on the screen the view gives back.
    return yield* Effect.forEach(told, (event) =>
      Option.match(lineOf({ event, color }), { onNone: () => Effect.void, onSome: (line) => Console.log(line) }), { concurrency: 1, discard: true });
  });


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
