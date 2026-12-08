/**
 * The process host: managed instances as child processes on this machine, run with the machinery of `mk server`, on
 * `@minekube/host` like any other host. `mk daemon --host` runs it for the networks that granted it at an API, `mk dev`
 * for the dev network at the local API. It is the host for machines without Docker; `mk dev` uses it until the
 * Cloudflare Containers host runs locally.
 *
 * - An instance lives in `<instances>/<network>/<name>/`: `instance.json` (the generation it holds, the id of the key
 *   it last had, and which generation its token is for), `join.token` (mode 600), `server.pid` while its server
 *   runs, `console.log`, `rcon.json` (mode 600) for a Paper server, and `data/`, its `/data` unless a volume is mounted
 *   there.
 * - A Paper server's RCON listens on loopback, at a port and with a password of its start, both in `rcon.json`: the
 *   console of `mk dev` sends commands there. Never anything but this machine reaches it.
 * - One host at a time runs the instances of a Minekube home (`<instances>/.host.lock`). A server outlives a host that
 *   was killed: the next host stops the server `server.pid` names, once it checked that it is that instance's java,
 *   before it starts the instance again or removes anything of it.
 * - A volume is a directory, `<volumes>/<network>/<volume>/`, kept until it is deleted on its own: the host never
 *   deletes one. A volume at `/data` is the server's directory; one under it is linked into it.
 * - Without a volume at `/data` an instance starts with a new directory each time, as a pod with an `emptyDir` does,
 *   so local works as the cluster does: its world and key last only while it runs.
 * - Stopping is graceful: Paper gets `stop` on its console, which it answers by saving and stopping, also on Windows,
 *   where a signal kills a process at once; a server still there after 60 s gets SIGTERM, and SIGKILL 60 s later.
 *   Minestom, which saves nothing and has no console, gets SIGTERM right away.
 * - It enrolls an instance whose key the API has not bound with a one-time token in `join.token`, never an environment
 *   variable or a log line, unless it holds one for the generation still; and re-keys an instance only when its key
 *   file is gone while the API has a key bound (`member`), by that key's id.
 * - A dev host (`mk dev`'s) grants an instance's `development` as far as it can keep it safe (`granted`); every other
 *   host runs its servers as production does and says once that it ignores it. A login server is its network's
 *   `servers:<network>` with the role `login_server` at the API on this machine (`loginServers`).
 */
import { Host, HostError, HostKeys } from "@minekube/host";
import { Database } from "bun:sqlite";
import { type InstancePlatform, type Observed, Spec } from "@minekube/network/Instances";
import { PlatformVersion } from "@minekube/network/Registry";
import { devAddresses, devDirectoriesIn } from "@minekube/alchemy/DevSlot";
import { Array, Cause, Clock, Console, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Option, Order, Path, Queue, Record, Schedule, Schema, Scope, Stream, String } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { home, javaExecutable, runtimeJar, versions as pinnedVersions } from "./installation.ts";
import { keyIdOf, localApi, loginServers, managerClient } from "./minekube-api.ts";
import { refused } from "@minekube/alchemy/Manager";
import * as Operator from "@minekube/alchemy/Operator";
import { download, jarName, resolve } from "./platforms.ts";
import { localJoin } from "./addresses.ts";
import { irohRelayOf, listening, slotRelay } from "./relay.ts";
import { localPort, localServer, nativeAccess, prepareMinestom, runtimeData, setLine } from "./server.ts";
import { noProfiler, offlineUuid, productionEnvironment } from "./development.ts";
import { controlEnvironment } from "./profiler-control.ts";
import { paperJars } from "./types.ts";
import { killedStarting, readiness, stopped, stopOverStdin } from "./stop.ts";
import { linkDirectory, pointsAt } from "./links.ts";
import { alive, minestomAcceptsTransfers } from "./processes.ts";

/** What the process host needs to know besides what each instance's spec says. */
export interface ProcessHostOptions {
  /** Where instances live, `<network>/<name>` in it. */
  readonly instances: string;
  /** Where volumes live, `<network>/<volume>` in it. */
  readonly volumes: string;
  /** The API the instances' connectors join. */
  readonly api: string;
  /** The iroh relays the instances' connectors pick their home relay from. */
  readonly relays: ReadonlyArray<string>;
  /** The Java executable of the servers. */
  readonly java: string;
  /** Players join without a Minecraft account (offline mode), as dev clients do: for a relay only this machine reaches. */
  readonly offlineMode: boolean;
  /** The Minecraft EULA is accepted for the Paper servers it runs. */
  readonly eula: boolean;
  /** The platform versions it serves. */
  readonly versions: { readonly paper: ReadonlyArray<string>; readonly minestom: ReadonlyArray<string> };
  /**
   * Set for a dev host only, `mk dev`'s on a developer's machine: it grants an instance's `development` (`granted`).
   * Without it the servers run as production does, whatever their spec or mk's own environment says.
   */
  readonly development?: DevelopmentGrant;
  /**
   * The arguments of `java` that run the server of `spec` in `data`, set up there: the Paper and Minestom servers of
   * `mk server` unless given.
   */
  readonly serverCommand?: (network: string, name: string, spec: AssignedSpec, data: string) => Effect.Effect<ReadonlyArray<string>, Host.HostError>;
  /** The Paper jar of `version`, its Paperclip repository and the runtime's jar: downloaded and patched unless given. */
  readonly paperServer?: (version: string) => Effect.Effect<{ readonly jar: string; readonly repository: string; readonly runtime: string }, Host.HostError>;
}

/** What a dev host may grant, by where it runs. */
export interface DevelopmentGrant {
  /**
   * Whether players reach its servers from this machine only, through the relay `mk dev` started on loopback: only
   * then is a name in offline mode the developer's, so only then does an operator named in `development` become one,
   * and a login server give codes for it. A relay `mk dev` did not start may listen beyond this machine.
   */
  readonly loopbackOnly: boolean;
  /**
   * The API on this machine whose roles mk gives as its admin (`http://localhost:<port>`), for a login server: none
   * when the host's API is another, which has its login servers by its own roles.
   */
  readonly loginApi: Option.Option<string>;
  /**
   * What its development instances answer server-list pings with: `<project> · <branch>` of the project mk dev runs
   * (`motdOf`). The host's, not the spec's, so a new branch is no new generation, which would wipe their data.
   */
  readonly motd: string;
  /**
   * The environment that gives a server the slot's profiler endpoint (`controlEnvironment`), for `mk profile` and mk
   * dev's `p`. The slot has one: the first development instance the host starts holds it until it stops, and the
   * next one started after that gets it. None without.
   */
  readonly profiler?: Effect.Effect<Readonly<Record<string, string>>, Host.HostError>;
}

/** What a host grants an instance: its servers' environment, its console, MOTD and login API. */
export interface Granted {
  readonly environment: Readonly<Record<string, string>>;
  /** RCON on loopback for `mk dev`'s `/` (Paper), its password of each start in `rcon.json` (mode 600). */
  readonly console: boolean;
  readonly motd: Option.Option<string>;
  readonly loginApi: Option.Option<string>;
  /** What of `development` it ignores, each with why, said once per generation. */
  readonly ignored: ReadonlyArray<string>;
}

/**
 * What a host grants an instance of `spec`'s `development`. A host that is no dev host runs every server as production
 * does and ignores all of it. A dev host makes every instance a development instance, as far as `development` asks (`MINEKUBE_DEV=1`, the runtime's notices
 * for every player), with operators by the UUID they have on its servers: their own in online mode, the one their name
 * gives in offline mode, only where players reach the servers from this machine alone (`loopbackOnly`); a console;
 * its MOTD; and the login server role of its network, only at the API on this machine, and in offline mode as operators only where
 * this machine alone reaches it: a login server gives a player codes for the name they joined with. Always every
 * variable, so none comes through from mk's own environment.
 */
export const granted = ({ spec, ...host }: { readonly spec: AssignedSpec; readonly offlineMode: boolean; readonly development: Option.Option<DevelopmentGrant> }): Granted => {
  const production = { environment: { ...productionEnvironment }, console: false, motd: Option.none<string>(), loginApi: Option.none<string>() };
  if (Option.isNone(host.development)) {
    return { ...production, ignored: spec.development === undefined ? [] : ["development: this host is no dev host (mk dev's), so its servers run as production does"] };
  }
  const grant = host.development.value;
  // A stack's servers ask for nothing (their spec has no `development`): on a dev host each is a development instance
  // all the same, with its console and MOTD, and no operator or login server, which only a spec names.
  const wanted = spec.development ?? {};
  const operators = wanted.operators ?? [];
  const trusted = !host.offlineMode || grant.loopbackOnly;
  const ops = trusted ? Array.map(operators, (player) => (host.offlineMode ? offlineUuid(player.name) : player.id)) : [];
  const login = wanted.loginServer === true && trusted ? grant.loginApi : Option.none<string>();
  const beyond = "players come through a relay mk dev did not start, which may listen beyond this machine, and in offline mode anyone there may take a name";
  const ignored = [
    ...(operators.length > 0 && !trusted ? [`development.operators: ${beyond}`] : []),
    ...(wanted.loginServer === true && !trusted ? [`development.loginServer: ${beyond} and get its login codes`] : []),
    ...(wanted.loginServer === true && trusted && Option.isNone(grant.loginApi) ? ["development.loginServer: only the API on this machine, whose admin mk is, has its dev server as login server"] : []),
  ];
  return {
    environment: { MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: Array.join(ops, ","), ...noProfiler },
    console: spec.development === undefined || wanted.console === true,
    motd: Option.some(grant.motd),
    loginApi: login,
    ignored,
  };
};

/** What `instance.json` keeps of an instance. */
const State = Schema.Struct({
  /** The generation the instance was made for. */
  generation: Schema.Int,
  /** The generation the token in `join.token` was made for, and until when it lets a key join. */
  token: Schema.optionalKey(Schema.Struct({ generation: Schema.Int, expiresAt: Schema.Int })),
});
type State = typeof State.Type;
const StateJson = Schema.fromJsonString(State, { space: 2 });
const PrettyJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });

/** An instance's spec as its host gets it. */
export type AssignedSpec = Omit<Spec, "input">;

/** Where the runtime keeps its files in a server's directory: `connector.json` and the key. */
const runtimeFolder = (platform: InstancePlatform) => runtimeData[platform];

/** How long a server has to stop after SIGTERM before it is killed. */
const stopWithin = Duration.seconds(60);

/** The spec's JVM system properties as arguments, after the host's own, so a spec's wins: `-Dname=value`. */
export const propertyArguments = (spec: AssignedSpec) => Array.map(Record.toEntries(spec.properties ?? {}), ([name, value]) => `-D${name}=${value}`);

/** A server that exits this soon after it started counts towards a crash loop. */
const crashWithin = 60_000;
/** Crashes in a row after which an instance failed (`CrashLoop`). */
const crashes = 3;

/**
 * Which token an instance starting now needs: none while it holds an unexpired one for its generation, or while its
 * key is bound and it still has it; a token for a new key while the API has none bound (`enroll`); a re-key of the
 * bound key (`member`) when the instance's key file is gone (its directory new, its volume gone). Never a re-key of a
 * key the instance still has.
 */
export const tokenFor = (instance: { readonly enroll: boolean; readonly member: string | undefined; readonly hasKey: boolean; readonly holdsToken: boolean }) => {
  if (instance.holdsToken) return { _tag: "None" } as const;
  if (instance.enroll) return { _tag: "Enroll" } as const;
  if (instance.hasKey || instance.member === undefined) return { _tag: "None" } as const;
  return { _tag: "Rekey", key: instance.member } as const;
};

/** The system property that marks a java process as the server of the instance in a directory, for `ps` to find. */
export const instanceMarker = (dir: string) => `-Dminekube.instance=${dir}`;

/** Where an instance's directory keeps the RCON of its Paper server: `{ port, password }`. */
export const rconFile = "rcon.json";

/** The RCON of an instance's Paper server, on loopback. */
export const InstanceRcon = Schema.Struct({ port: Schema.Int, password: Schema.String });
export type InstanceRcon = typeof InstanceRcon.Type;

/** `count` ports nothing on this machine listens on now, each another: all are held until all are known. */
const freePorts = (count: number) =>
  Effect.sync(() => {
    const listeners = Array.makeBy(count, () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } }));
    const ports = Array.map(listeners, (listener) => listener.port);
    for (const listener of listeners) listener.stop(true);
    return ports;
  });

/** What a server that exits with `code` was stopped by: the JVM exits with 128 and the signal after its shutdown hooks. */
const stoppedBy = (code: number) => Option.fromUndefinedOr(({ 129: "SIGHUP", 130: "SIGINT", 143: "SIGTERM" } as Record<number, string | undefined>)[code]);

class HostRunning extends Schema.TaggedError<HostRunning, { readonly brand: unique symbol }>()("HostRunning", { instances: Schema.String, pid: Schema.Int }) {
  override get message() {
    return `Another host runs the instances in ${this.instances}${this.pid > 0 ? ` (process ${this.pid})` : ""}: stop it first, or let mk dev leave them to it`;
  }
}

/**
 * Holds `<instances>/.host.lock` while the scope is open, so one host at a time runs the instances there: `mk dev` or
 * `mk daemon --host`, never both. The lock is the operating system's: an exclusive transaction on a SQLite file, which
 * one process at a time holds and which ends with the process however it ends, so no lock outlives its host and none
 * is ever taken over. `.host.pid` says which process holds it, for the message of the next, and whether it is a dev
 * host (`mk dev`'s, `dev`), for `mk dev` to say what the instances get (`instancesHolder`).
 * The lock is a POSIX record lock, which ends when its process closes any descriptor of the file: nothing else in
 * this process may open `.host.lock`, so the inventory skips dot entries.
 */
export const holdInstances = Effect.fn("holdInstances")(function* (instances: string, holder: "dev" | "production" = "production") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(instances, ".host.lock");
  const pidFile = path.join(instances, ".host.pid");
  yield* fs.makeDirectory(instances, { recursive: true });
  const locked = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new Database(file, { create: true }),
      catch: (cause) => Host.HostError.make({ reason: `The lock ${file}: ${globalThis.String(cause)}` }),
    }),
    (database) => Effect.sync(() => database.close(false)),
  );
  const taken = yield* Effect.result(Effect.try({
    try: () => {
      locked.run("PRAGMA busy_timeout = 0");
      locked.run("BEGIN EXCLUSIVE");
    },
    catch: (cause) => globalThis.String(cause),
  }));
  if (taken._tag === "Failure") {
    if (!String.includes("locked")(taken.failure)) return yield* Host.HostError.make({ reason: `The lock ${file}: ${taken.failure}` });
    const text = yield* fs.readFileString(pidFile).pipe(Effect.orElseSucceed(() => ""));
    return yield* HostRunning.make({ instances, pid: Number.parseInt(String.trim(text), 10) || 0 });
  }
  const mine = holder === "dev" ? `${process.pid} dev\n` : `${process.pid}\n`;
  yield* Operator.writeSecret(pidFile, mine);
  yield* Effect.addFinalizer(() =>
    fs.readFileString(pidFile).pipe(
      Effect.flatMap((text) => (text === mine ? fs.remove(pidFile, { force: true }) : Effect.void)),
      Effect.ignore,
    )
  );
});

/** The process that holds the instances in `instances` (`holdInstances`) by its `.host.pid`, and whether it is a dev host. */
export const instancesHolder = (instances: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs.readFileString(path.join(instances, ".host.pid")).pipe(Effect.option);
    return Option.map(text, (said) => ({ pid: Number.parseInt(String.trim(said), 10) || 0, dev: String.endsWith(" dev")(String.trim(said)) }));
  });

/** The process host with `options`, for `Host.run`. */
export const processHost = Effect.fn("processHost")(function* (options: ProcessHostOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Scope.Scope;
  const root = yield* home;
  const seen = yield* Queue.unbounded<Host.Observation>();
  /** The server of each instance that runs, by `<network>/<name>`, with the generation it runs. */
  const running = new Map<string, { readonly generation: number; readonly fiber: Fiber.Fiber<void>; readonly start: number }>();
  /** The newest generation of each instance whose ignored `development` this host has said: once each. */
  const ignoredSaid = new Map<string, number>();
  let starts = 0;
  // The development instance that holds the slot's profiler endpoint (`DevelopmentGrant.profiler`), by its start.
  let profiled: { readonly key: string; readonly start: number } | undefined;

  const observe = (network: string, observed: Observed) => Effect.asVoid(Queue.offer(seen, { network, observed }));
  const directory = (network: string, name: string) => path.join(options.instances, network, name);

  const readState = (dir: string) =>
    fs.readFileString(path.join(dir, "instance.json")).pipe(
      Effect.flatMap(Schema.decodeEffect(StateJson)),
      Effect.option,
    );
  const writeState = (dir: string, state: State) =>
    Effect.flatMap(Schema.encodeEffect(StateJson)(state), (json) => fs.writeFileString(path.join(dir, "instance.json"), `${json}\n`));

  /** The directory the server runs in: the volume at `/data`, else the instance's own `data`. */
  const dataOf = (network: string, name: string, spec: AssignedSpec) => {
    const volume = spec.volumes?.["/data"];
    return volume === undefined ? path.join(directory(network, name), "data") : path.join(options.volumes, network, volume.name);
  };

  /** Whether `data` holds the instance's key: a key file the runtime made there, that reads as one. */
  const hasKey = (platform: InstancePlatform, data: string) =>
    Effect.gen(function* () {
      const file = path.join(data, runtimeFolder(platform), "instance.key");
      if (!(yield* fs.exists(file))) return false;
      const seed = yield* fs.readFileString(file);
      const id = yield* Effect.option(keyIdOf(seed));
      return Option.isSome(id);
    });

  /**
   * Whether the process `pid` runs the server of the instance in `dir`: the java this host started there. Its command
   * line comes from `ps`, or on Windows, which has none, from the process's WMI record; quotes Windows puts around
   * an argument with a space are no part of it.
   */
  const serverOf = (pid: number, dir: string) =>
    Effect.scoped(Effect.gen(function* () {
      const asked = process.platform === "win32"
        ? ChildProcess.make("powershell", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { stdin: "ignore" })
        : ChildProcess.make("ps", ["-o", "command=", "-p", `${pid}`], { stdin: "ignore" });
      const handle = yield* spawner.spawn(asked);
      const printed = yield* Stream.mkString(Stream.decodeText(handle.stdout));
      const command = String.replaceAll("\"", "")(printed);
      yield* handle.exitCode;
      return String.includes(options.java)(command) && String.includes(`${instanceMarker(dir)} `)(`${String.trim(command)} `);
    })).pipe(Effect.orElseSucceed(() => false));

  /** Whether the process `pid` is still there. */
  const alive = (pid: number) => Effect.try({ try: () => process.kill(pid, 0), catch: () => "gone" }).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

  /** Sends `name` to `pid`, if it is still there. */
  const signal = (pid: number, name: "SIGTERM" | "SIGKILL") => Effect.ignore(Effect.try({ try: () => process.kill(pid, name), catch: () => "gone" }));

  /**
   * Stops the server `server.pid` in `dir` names, left by a host that was killed: with SIGTERM, which Paper answers
   * by saving and stopping, and killed after `stopWithin`; then the pid file goes. On Windows a signal kills it at once
   * without saving: its console went with the host that started it, and its RCON is off. A pid of another process (the server exited, the pid taken
   * since) is left alone.
   */
  const reap = (dir: string) =>
    Effect.gen(function* () {
      const file = path.join(dir, "server.pid");
      const text = yield* fs.readFileString(file).pipe(Effect.option);
      if (Option.isNone(text)) return;
      const pid = Number.parseInt(String.trim(text.value), 10);
      if (Number.isInteger(pid) && pid > 0 && (yield* serverOf(pid, dir))) {
        yield* Console.error(`The server of ${dir} outlived its host (process ${pid}): stopping it`);
        yield* signal(pid, "SIGTERM");
        const gone = alive(pid).pipe(Effect.flatMap((on) => (on ? Effect.fail("running" as const) : Effect.void)));
        const stopped = yield* gone.pipe(Effect.retry(Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: stopWithin }))), Effect.option);
        if (Option.isNone(stopped)) {
          yield* signal(pid, "SIGKILL");
          yield* gone.pipe(Effect.retry(Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))), Effect.ignore);
        }
      }
      yield* fs.remove(file, { force: true });
    });

  /**
   * Stops the server of the instance if one runs, gracefully, and waits until it is gone: the one this host runs,
   * and one a host before it left running. Nothing of an instance is removed before this.
   */
  const stop = (network: string, name: string) =>
    Effect.gen(function* () {
      const key = `${network}/${name}`;
      const server = running.get(key);
      if (server !== undefined) {
        running.delete(key);
        yield* Fiber.interrupt(server.fiber);
      }
      yield* reap(directory(network, name));
    });

  /** The jar of the Paper build `version` names and its Paperclip repository, patched once into the Minekube home's cache. */
  const paperBuild = (version: string) =>
    Effect.gen(function* () {
      const cache = path.join(root, "cache", "paper");
      const pinned = yield* resolve("paper", { version }, [cache]);
      const downloaded = yield* download(pinned, cache);
      const jar = path.join(cache, downloaded);
      const repository = path.join(cache, String.replace(jarName(pinned), /\.jar$/u, ""));
      yield* paperJars(options.java, jar, repository);
      return { jar, repository };
    });

  /** Sets `server.properties` in `data` to what the host decides: loopback only, a port of its own, RCON only on `rcon`. */
  const serverProperties = (data: string, port: number, motd: string, rcon: Option.Option<InstanceRcon> = Option.none()) =>
    Effect.gen(function* () {
      const file = path.join(data, "server.properties");
      // New Paper servers turn the allowlist on; who may join is the network's to say, so a new server starts with it
      // off, and a game that wants one turns it on.
      const current = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "white-list=false\n";
      const settings = [
        ["server-ip", localServer],
        ["server-port", `${port}`],
        ["online-mode", options.offlineMode ? "false" : "true"],
        ["enable-rcon", Option.isSome(rcon) ? "true" : "false"],
        // Without one, the password of an earlier start goes too.
        ...(Option.isSome(rcon) ? [["rcon.port", `${rcon.value.port}`], ["rcon.password", rcon.value.password], ["broadcast-rcon-to-ops", "false"]] as const : [["rcon.password", ""]] as const),
        // As on the dev server and in Kubernetes: which blocks players may change is the game's to say.
        ["spawn-protection", "0"],
        // And players come from another server by Minecraft's transfer too, as the hub sends them.
        ["accepts-transfers", "true"],
        ["motd", motd],
      ] as const;
      // Each value on its one line: no control character (a line break) or backslash (an escape, or a line that goes
      // on), so none sets another key, whoever gave it.
      const oneLine = String.replace(/[\p{Cc}\\]+/gu, "");
      // Mode 600, as it may hold the RCON password: written new, so an older file's mode goes too. Paper keeps it.
      yield* Operator.writeSecret(file, Array.reduce(settings, current, (text, [key, value]) => setLine(text, `${key}=`, oneLine(value))));
    });

  const development = Option.fromUndefinedOr(options.development);
  const grantOf = (spec: AssignedSpec) => granted({ spec, offlineMode: options.offlineMode, development });

  /** The command that runs the server of `spec` in `data`, set up there. */
  const mkServerCommand = (network: string, name: string, spec: AssignedSpec, data: string) =>
    Effect.gen(function* () {
      // The game's port and the console's, new for each start: one taken since the last start is not tried again.
      const [port, rconPort] = yield* freePorts(2);
      const heap = Math.max(128, Math.floor(spec.resources.memoryMiB * 0.75));
      const grant = grantOf(spec);
      const motd = Option.getOrElse(grant.motd, () => `${network}/${name}`);
      yield* serverProperties(data, port, motd);
      if (spec.platform === "minestom") {
        const runtime = yield* runtimeJar("minestom-runtime");
        const classPath = yield* prepareMinestom(data, port, spec.version, runtime);
        yield* serverProperties(data, port, motd);
        return ["-Xms128M", `-Xmx${heap}M`, nativeAccess, minestomAcceptsTransfers, ...propertyArguments(spec), "-cp", Array.join(classPath, process.platform === "win32" ? ";" : ":"), "com.minekube.minestom.Launcher"];
      }
      const rconJson = path.join(directory(network, name), rconFile);
      yield* fs.makeDirectory(directory(network, name), { recursive: true });
      if (grant.console) {
        // The console's RCON, on loopback as the server is (server-ip), with a password of this start.
        const rcon: InstanceRcon = { port: rconPort, password: Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex") };
        yield* serverProperties(data, port, motd, Option.some(rcon));
        const json = yield* Schema.encodeEffect(Schema.fromJsonString(InstanceRcon))(rcon);
        yield* Operator.writeSecret(rconJson, `${json}\n`);
      } else yield* fs.remove(rconJson, { force: true });
      const { jar, repository, runtime } = yield* (options.paperServer ?? ((version: string) =>
        Effect.all({ build: paperBuild(version), runtime: runtimeJar("paper-runtime") }, { concurrency: 1 }).pipe(Effect.map(({ build, runtime }) => ({ ...build, runtime })))
      ))(spec.version);
      // The libraries the runtime's plugin.yml names, which Paper resolves into ./libraries: shared by every instance,
      // as the image links its own, so a new directory starts without downloading them again.
      const libraries = path.join(data, "libraries");
      const shared = path.join(root, "cache", "paper-plugin-libraries");
      yield* fs.makeDirectory(shared, { recursive: true });
      if (!(yield* fs.exists(libraries))) yield* linkDirectory({ target: shared, link: libraries });
      return [
        "-Xms256M", `-Xmx${heap}M`, nativeAccess, `-DbundlerRepoDir=${repository}`, "-Dcom.mojang.eula.agree=true", ...propertyArguments(spec),
        "-jar", jar, "--nogui", `--add-plugin=${runtime}`,
      ];
    }).pipe(Effect.mapError((error) => Host.HostError.make({ reason: `${network}/${name}: ${error.message}` })));
  const serverCommand = options.serverCommand ?? mkServerCommand;

  /** Links each volume mounted under `/data` into `data`, its directory made where missing. */
  const mountVolumes = (network: string, spec: AssignedSpec, data: string) =>
    Effect.forEach(Record.toEntries(spec.volumes ?? {}), ([mount, volume]) =>
      Effect.gen(function* () {
        const target = path.join(options.volumes, network, volume.name);
        yield* fs.makeDirectory(target, { recursive: true });
        if (mount === "/data") return;
        const link = path.join(data, String.slice(mount, "/data/".length));
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        const existing = yield* Effect.option(fs.readLink(link));
        if (Option.isSome(existing) && pointsAt({ read: existing.value, target })) return;
        yield* fs.remove(link, { recursive: true, force: true });
        yield* linkDirectory({ target, link });
      }), { concurrency: 1, discard: true });

  /**
   * Runs the server with `args` until interrupted (then stops it gracefully), observing its starts and exits. A server
   * that exits by itself starts again with the arguments `again` gives, unless it exited within a minute of its start
   * `crashes` times in a row: then the instance failed (`CrashLoop`). A server stopped by a signal (Ctrl-C in the
   * terminal of its host's process group, SIGTERM, SIGHUP) was stopped, not crashed: it starts again only when the next
   * reconcile wants it running.
   */
  const supervise = <R>(
    network: string,
    name: string,
    generation: number,
    data: string,
    first: ReadonlyArray<string>,
    again: Effect.Effect<ReadonlyArray<string>, Host.HostError, R>,
    platform: InstancePlatform,
    environment: Readonly<Record<string, string>>,
  ) =>
    Effect.gen(function* () {
      const dir = directory(network, name);
      const log = path.join(dir, "console.log");
      const pidFile = path.join(dir, "server.pid");
      let crashed = 0;
      let args = first;
      while (true) {
        const started = yield* Clock.currentTimeMillis;
        const code = yield* Effect.scoped(Effect.gen(function* () {
          const logged = yield* Deferred.make<void>();
          let reader = Option.none<Fiber.Fiber<void>>();
          let stopping = Option.none<number>();
          // Whether it stopped before it said it was ready: then nothing was saved, and it was killed unless it exited within `startingGrace`.
          let unready = false;
          const watched = yield* readiness(platform);
          // Added before the server starts, so it runs once the server is gone: what it said while it stopped is in
          // its log, then the pid file goes (not sooner: a host killed while the server stops leaves it to the next
          // host), and how long the stop took is told.
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              if (Option.isSome(reader)) {
                yield* Deferred.await(logged).pipe(Effect.timeout("10 seconds"), Effect.ignore);
                // A process the server left behind may hold its output open: the reading ends here all the same.
                yield* Fiber.interrupt(reader.value);
              }
              yield* Effect.ignore(fs.remove(pidFile, { force: true }));
              if (Option.isNone(stopping)) return;
              const now = yield* Clock.currentTimeMillis;
              const took = `${((now - stopping.value) / 1000).toFixed(1)} s`;
              yield* Console.log(`✓ ${name} stopped${unready ? " before it was ready" : ""} (${took})`);
            })
          );
          // In this host's process group, not its own: a terminal that closes (SIGHUP) stops the server too. A host
          // killed outright leaves it running; `server.pid` lets the next host stop it.
          // stdin is the server's console: `stop` there saves the worlds before the exit, also on Windows, where a
          // signal kills the process at once.
          const handle = yield* spawner.spawn(ChildProcess.make(options.java, [instanceMarker(dir), ...args], {
            cwd: data, stdin: "pipe", detached: false, forceKillAfter: stopWithin, env: environment, extendEnv: true,
          }));
          yield* fs.writeFileString(pidFile, `${handle.pid}\n`);
          // In no scope: the log keeps all the server says, also while it stops, until its output ends.
          // Its output is read to the end even when the log cannot take it (a full disk): a server whose output nobody
          // reads blocks as it writes, also while it saves.
          const output = Stream.tap(handle.all, watched.see);
          const reading = yield* Effect.forkDetach(Stream.run(output, fs.sink(log, { flag: "a" })).pipe(
            Effect.catch(() => Stream.runDrain(output)),
            Effect.ignore,
            Effect.ensuring(Deferred.done(logged, Exit.void)),
          ));
          reader = Option.some(reading);
          // Added after the server starts, so it runs before the spawner stops it (SIGTERM): the stop starts here and
          // takes as long as the server does. Paper is asked over its stdin, which saves its worlds, also on Windows. A
          // server that has not said it is ready has no world to save: it is killed after `startingGrace`, 5 s.
          yield* Effect.addFinalizer((exit) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) stopping = Option.some(now);
              if (!(yield* watched.ready) && (yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false)))) {
                unready = true;
                return yield* killedStarting(handle);
              }
              if (platform === "paper") yield* stopped({ handle, stop: stopOverStdin, within: stopWithin });
            })
          );
          yield* observe(network, { name, generation, state: "Running" });
          return yield* handle.exitCode;
        }));
        const signal = stoppedBy(code);
        if (Option.isSome(signal)) {
          yield* Console.log(`✓ ${name} stopped (${signal.value})`);
          return yield* observe(network, { name, generation, state: "Stopped" });
        }
        const ran = (yield* Clock.currentTimeMillis) - started;
        crashed = ran < crashWithin ? crashed + 1 : 1;
        yield* Console.error(`The server of ${network}/${name} exited with code ${code}; see ${log}`);
        if (crashed >= crashes) return yield* observe(network, { name, generation, state: "Failed", reason: "CrashLoop" });
        yield* observe(network, { name, generation, state: "Starting" });
        yield* Effect.sleep(Duration.seconds(5 * crashed));
        args = yield* again;
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.andThen(
          Console.error(`The server of ${network}/${name} could not start: ${error.message}`),
          observe(network, { name, generation, state: "Failed", reason: "CrashLoop" }),
        )
      ),
    );

  /** The token in `join.token`, if `state` holds one for `generation` that still lets a key join. */
  const holdsToken = (state: State, generation: number, now: number) =>
    state.token !== undefined && state.token.generation === generation && state.token.expiresAt > now + 60_000;

  const reconcile = (network: string, instance: Host.Wanted, enroll: Host.Enroll) =>
    Effect.gen(function* () {
      const key = `${network}/${instance.name}`;
      const dir = directory(network, instance.name);
      const stored = yield* readState(dir);
      if (instance.desired === "Gone") {
        // A removal of a generation older than the one held is about an instance gone since: this one stays.
        if (Option.isSome(stored) && stored.value.generation > instance.generation) return;
        yield* stop(network, instance.name);
        // Everything of it but its volumes.
        return yield* fs.remove(dir, { recursive: true, force: true });
      }
      const { spec, generation } = instance;
      const failed = (reason: Observed["reason"], why: string) =>
        Effect.andThen(Console.error(`${key} (generation ${generation}) cannot run: ${why}`), observe(network, { name: instance.name, generation, state: "Failed", ...(reason === undefined ? {} : { reason }) }));
      if (!Array.contains(options.versions[spec.platform], spec.version)) {
        // This host never ran this generation; one it ran before stops, as for any new generation.
        yield* stop(network, instance.name);
        return yield* observe(network, { name: instance.name, generation, state: "Failed", reason: "Unsupported" });
      }
      yield* fs.makeDirectory(dir, { recursive: true });
      const data = dataOf(network, instance.name, spec);
      let state: State = Option.getOrElse(stored, () => ({ generation }));
      if (Option.isNone(stored) || stored.value.generation !== generation) {
        // A new generation replaces the old: its server stops, its directory and token go.
        yield* stop(network, instance.name);
        yield* fs.remove(path.join(dir, "data"), { recursive: true, force: true });
        yield* fs.remove(path.join(dir, "join.token"), { force: true });
        state = { generation };
        yield* writeState(dir, state);
      }
      if (instance.desired === "Stopped") {
        yield* stop(network, instance.name);
        return yield* observe(network, { name: instance.name, generation, state: "Stopped" });
      }
      // Only a server that runs needs the EULA accepted; a stopped instance does not.
      if (spec.platform === "paper" && !options.eula) {
        return yield* failed("EulaNotAccepted", "the Minecraft EULA is not accepted for the Paper servers of this host: run it with --accept-eula");
      }
      const now = yield* Clock.currentTimeMillis;
      const tokenFile = path.join(dir, "join.token");
      /** Asks for a token and keeps it in `join.token`, for the server's connector to join with. */
      const takeToken = (rekey: string | undefined) =>
        Effect.gen(function* () {
          const enrollment = yield* enroll(rekey === undefined ? {} : { rekey });
          yield* Operator.writeSecret(tokenFile, enrollment.token);
          state = { ...state, token: { generation, expiresAt: enrollment.expiresAt } };
          yield* writeState(dir, state);
        });

      if (running.get(key)?.generation === generation) {
        // It runs: a key the API has not bound yet joins with a token, which its connector reads again on each try.
        if (instance.enroll && !holdsToken(state, generation, now)) yield* takeToken(undefined);
        return yield* observe(network, { name: instance.name, generation, state: "Running" });
      }

      // Whatever server of it still runs, this host's or one a host before it left, stops before anything changes.
      yield* stop(network, instance.name);
      yield* observe(network, { name: instance.name, generation, state: "Starting" });
      if (spec.volumes?.["/data"] === undefined) {
        // A new directory for each start, as an emptyDir: the key the last start made is gone with it.
        state = { generation };
        yield* fs.remove(data, { recursive: true, force: true });
        yield* fs.remove(tokenFile, { force: true });
        yield* writeState(dir, state);
      }
      yield* fs.makeDirectory(path.join(data, runtimeFolder(spec.platform)), { recursive: true });
      yield* mountVolumes(network, spec, data);
      const keyed = yield* hasKey(spec.platform, data);
      const token = tokenFor({ enroll: instance.enroll, member: instance.member, hasKey: keyed, holdsToken: holdsToken(state, generation, now) });
      if (token._tag === "Enroll") yield* takeToken(undefined);
      // The key file is gone while the API has a key bound: a re-key of that key, compared and set by the API.
      if (token._tag === "Rekey") yield* takeToken(token.key);
      const hasToken = yield* fs.exists(tokenFile);
      const connector = yield* Schema.encodeEffect(PrettyJson)({
        relays: options.relays,
        directory: { api: options.api },
        ...(hasToken ? { join: { network, token: tokenFile } } : {}),
      });
      yield* fs.writeFileString(path.join(data, runtimeFolder(spec.platform), "connector.json"), `${connector}\n`);
      const grant = grantOf(spec);
      if (grant.ignored.length > 0 && (ignoredSaid.get(key) ?? 0) < generation) {
        ignoredSaid.set(key, generation);
        for (const why of grant.ignored) yield* Console.error(`${key} ignores ${why}`);
      }
      const args = yield* serverCommand(network, instance.name, spec, data);
      starts += 1;
      const start = starts;
      const profiler = options.development?.profiler;
      const profiles = profiler !== undefined && (profiled === undefined || profiled.key === key);
      if (profiles) profiled = { key, start };
      // Without its token file the server starts all the same, with no profiler endpoint.
      const profilerEnvironment = profiles
        ? yield* profiler.pipe(Effect.catch((error) =>
          Effect.gen(function* () {
            if (profiled?.start === start) profiled = undefined;
            yield* Console.error(`${key} starts without the profiler endpoint: ${error.reason}`);
            return {};
          })))
        : {};
      // A login server: its network is the API's login server by a role, which mk (the local API's admin) gives.
      const loggingIn = Option.match(grant.loginApi, {
        onNone: () => Effect.succeed(grant.environment),
        onSome: (api) =>
          loginServers(api, network).pipe(
            Effect.andThen(Console.log(`${key} is a login server of ${api}: a game on it gives players codes for mk login`)),
            Effect.as(grant.environment),
            Effect.catch((error) => Effect.as(Console.error(`${key} is no login server: ${error.message}`), grant.environment)),
          ),
      });
      // A server that failed for good (CrashLoop) runs no more: the next reconcile starts it again.
      const supervised = Effect.scoped(Effect.flatMap(loggingIn, (environment) =>
        supervise(network, instance.name, generation, data, args, serverCommand(network, instance.name, spec, data), spec.platform, { ...environment, ...profilerEnvironment }))).pipe(
        Effect.ensuring(Effect.sync(() => {
          if (running.get(key)?.start === start) running.delete(key);
          if (profiled?.start === start) profiled = undefined;
        })),
      );
      const fiber = yield* Effect.forkIn(supervised, scope);
      running.set(key, { generation, fiber, start });
    }).pipe(
      Effect.mapError((error) => (error._tag === "HostError" ? error : Host.HostError.make({ reason: `${network}/${instance.name}: ${error.message}` }))),
    );

  const inventory = Effect.gen(function* () {
    // The host's own files there (`.host.lock`, `.host.token`) are no network.
    const entries = yield* fs.readDirectory(options.instances).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const networks = Array.filter(entries, (entry) => !String.startsWith(".")(entry));
    const held = yield* Effect.forEach(networks, (network) =>
      Effect.gen(function* () {
        const names = yield* fs.readDirectory(path.join(options.instances, network)).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        return yield* Effect.forEach(names, (name) =>
          Effect.map(readState(directory(network, name)), (state) =>
            Option.match(state, { onNone: () => [], onSome: ({ generation }) => [{ network, name, generation }] })), { concurrency: 1 });
      }), { concurrency: 1 });
    return Array.flatten(Array.flatten(held));
  });

  return Host.make({
    capabilities: { versions: { paper: options.versions.paper, minestom: options.versions.minestom }, classes: [], memorySnapshot: false },
    reconcile,
    inventory,
    observe: Stream.fromQueue(seen),
    // A first start may download a Paper build and let Paperclip patch it.
    reconcileTimeout: "15 minutes",
  });
});

/** The oldest Paper the runtime runs on: one jar for 1.21 and newer. */
const oldestPaper = [1, 21];

const isVersion = Schema.is(PlatformVersion);

/** Whether a Paper version is one the runtime runs on, by its numbers: 1.21 and newer. */
const runsOn = (version: string) => {
  const numbers = Array.map(String.split(version, "."), (part) => Number(part));
  if (Option.isSome(Array.findFirst(numbers, (number) => !Number.isInteger(number)))) return false;
  const [major, minor = 0] = numbers;
  return major > (oldestPaper[0] ?? 0) || (major === oldestPaper[0] && minor >= (oldestPaper[1] ?? 0));
};

const PaperVersions = Schema.Struct({ versions: Schema.Array(Schema.Struct({ version: Schema.Struct({ id: Schema.String }) })) });

/**
 * The platform versions the process host serves: every Paper version from 1.21 on that PaperMC lists (it downloads a
 * build when an instance needs it), the Paper and Minestom versions this CLI pins, and `also`, such as a project's.
 */
export const servedVersions = Effect.fn("servedVersions")(function* (also: { readonly paper?: ReadonlyArray<string>; readonly minestom?: ReadonlyArray<string> } = {}) {
  const pinned = yield* pinnedVersions;
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")), HttpClient.filterStatusOk);
  const listed = yield* http.get("https://fill.papermc.io/v3/projects/paper/versions").pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(PaperVersions)),
    Effect.map(({ versions }) => Array.filter(Array.map(versions, ({ version }) => version.id), (id) => isVersion(id) && runsOn(id))),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const sorted = (versions: ReadonlyArray<string>) => Array.sort(Array.dedupe(Array.filter(versions, isVersion)), Order.String);
  return {
    paper: sorted([...listed, pinned.paper.version, ...(also.paper ?? [])]),
    minestom: sorted([pinned.minestom, ...(also.minestom ?? [])]),
  };
});

/** How a process host reaches its API and which networks it serves, as `mk daemon --host` and `mk dev` run it. */
export interface ServeOptions {
  readonly api: string;
  /** The networks it serves; without them, those that grant the host, as the API says them live. */
  readonly networks?: ReadonlyArray<string>;
  /** The host's id at the API: the local API's default host (`Operator.hostId`) unless named. */
  readonly host?: string;
  /** A file with an enrollment code (`mk hosts enroll`): the host enrolls a key of its own with it, replacing any it had. */
  readonly enrollmentFile: Option.Option<string>;
  /** Where the host keeps its key (mode 600); in this slot's instances directory unless named. */
  readonly keyFile: Option.Option<string>;
  /** The iroh relays of the instances' connectors; the local relay's without any. */
  readonly relays: ReadonlyArray<string>;
  readonly offlineMode: boolean;
  readonly eula: boolean;
  readonly java: Option.Option<string>;
  /** Versions it serves besides those PaperMC lists and this CLI pins, such as the project's. */
  readonly versions?: { readonly paper?: ReadonlyArray<string>; readonly minestom?: ReadonlyArray<string> };
  /** Set for `mk dev`'s host only ([ProcessHostOptions.development]): a dev host. */
  readonly development?: DevelopmentGrant;
}

class NoRelay extends Schema.TaggedError<NoRelay, { readonly brand: unique symbol }>()("NoRelay", { api: Schema.String }) {
  override get message() {
    return `The instances of a host of ${this.api} pick their home relay from the relays that network's players come through: pass each with --relay`;
  }
}

/**
 * The host's credentials at `api`: the key it kept, if the API still has it as the host's; else a key enrolled with the
 * code in `enrollmentFile`; else, only at an API on this machine, where `mk` is the admin, the host is made (ownerless)
 * and enrolled with a code `mk` asks for itself. Any other API needs the owner's code (`mk hosts enroll`).
 */
const hostCredentials = Effect.fn("hostCredentials")(function* (options: { readonly api: string; readonly host: string; readonly enrollmentFile: Option.Option<string>; readonly keyFile: string }) {
  const fs = yield* FileSystem.FileSystem;
  const store = yield* HostKeys.fileStore(options.keyFile);
  const fromFile = Effect.gen(function* () {
    if (Option.isNone(options.enrollmentFile) || !(yield* fs.exists(options.enrollmentFile.value))) return Option.none<string>();
    const text = yield* fs.readFileString(options.enrollmentFile.value);
    return Option.some(String.trim(text));
  }).pipe(Effect.mapError((error) => HostError.make({ reason: `The enrollment file ${Option.getOrElse(options.enrollmentFile, () => "")}: ${error.message}` })));
  const code = Effect.gen(function* () {
    const given = yield* fromFile;
    if (Option.isSome(given) || !isLoopback(options.api)) return given;
    // The local API's host: `mk` is its admin, so the host is made without an owner and gets a code at once.
    const client = yield* managerClient(options.api).pipe(Effect.mapError((error) => HostError.make({ reason: error.message })));
    const made = yield* refused(client.hosts.put({ params: { host: options.host }, payload: {} }).pipe(Effect.andThen(client.hosts.enrollment({ params: { host: options.host } })))).pipe(
      Effect.mapError((error) => HostError.make({ reason: error.message })),
    );
    return Option.some(made.code);
  });
  const spent = Effect.gen(function* () {
    // A code works once: the file holds nothing of use now.
    if (Option.isSome(options.enrollmentFile)) yield* fs.remove(options.enrollmentFile.value, { force: true });
  }).pipe(Effect.mapError((error) => HostError.make({ reason: error.message })));
  return yield* HostKeys.ensure({ host: options.host, api: options.api, store, code, consumed: spent });
});

const isLoopback = (api: string) => ["localhost", "127.0.0.1", "[::1]"].includes(new URL(api).hostname);

/**
 * Sets up the process host for `options.networks` (or the networks that grant it) at `options.api`, in this dev slot's
 * directories, while the scope is open: the lock on its instances, its token and what it serves, failing when any is missing. Answers `run`, the
 * host itself, which runs until interrupted.
 */
export const serve = Effect.fn("serve")(function* (options: ServeOptions) {
  const path = yield* Path.Path;
  const directories = yield* Effect.flatMap(home, devDirectoriesIn);
  // A relay the instances' connectors reach: the local one for an API on this machine, else the ones the operator
  // names, since a host's token reads no network's relays.
  if (options.relays.length === 0 && !isLoopback(options.api)) return yield* NoRelay.make({ api: options.api });
  yield* holdInstances(directories.instances, options.development === undefined ? "production" : "dev");
  // The host's key signs a token for each request and socket: it never leaves this machine, and no token is kept.
  const credentials = yield* hostCredentials({
    api: options.api,
    host: options.host ?? Operator.hostId,
    enrollmentFile: options.enrollmentFile,
    keyFile: Option.getOrElse(options.keyFile, () => path.join(directories.instances, ".host-key.json")),
  });
  const java = yield* javaExecutable(options.java);
  const relays = options.relays.length > 0 ? options.relays : [(yield* irohRelayOf).url];
  const versions = yield* servedVersions(options.versions);
  const host = yield* processHost({
    instances: directories.instances,
    volumes: directories.volumes,
    api: options.api,
    relays,
    java,
    offlineMode: options.offlineMode,
    eula: options.eula,
    versions,
    ...(options.development === undefined ? {} : { development: options.development }),
  });
  const serving = options.networks === undefined ? "the networks that grant this host" : Array.join(options.networks, ", ");
  yield* Console.log(`Running the managed instances of ${serving} at ${options.api} as processes, in ${directories.instances}`);
  const run = Host.run(host).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the host's connection, for this host alone.
    Effect.provide(Host.layer({ api: options.api, token: credentials.token, ...(options.networks === undefined ? {} : { networks: options.networks }) })),
  );
  return { run };
});

/**
 * For `mk dev` with fixed instances in the dev network: the local API (the one running, else started in workerd), the
 * slot's relay unless one runs, the process host granted in the dev network as `mk hosts grant` does unless a grant
 * is there, and the process host itself unless a host of that id is connected already (`mk daemon --host`), all until
 * the scope closes. Local works as remote: the grant, the ensure and the wake all go through the API. Answers the API,
 * and where players join when it started the slot's relay.
 */
/**
 * `acquire`, and once its resource is released, `✓ <name> stopped (<s> s)`: what `mk dev` shows of each part as it
 * stops. Says nothing when `acquire` starts nothing (`starts` false: it uses one that ran already).
 */
export const visibly = Effect.fnUntraced(function* <A, E, R>(name: string, starts: boolean, acquire: Effect.Effect<A, E, R>) {
  if (!starts) return yield* acquire;
  let from = Option.none<number>();
  // Added first, so it runs last: after the release.
  yield* Effect.addFinalizer(() =>
    Option.match(from, {
      onNone: () => Effect.void,
      onSome: (at) => Effect.flatMap(Clock.currentTimeMillis, (now) => Console.log(`✓ ${name} stopped (${((now - at) / 1000).toFixed(1)} s)`)),
    })
  );
  const value = yield* acquire;
  yield* Effect.addFinalizer(() => Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => {
    from = Option.some(now);
  })));
  return value;
});

/**
 * How long the API mk dev started drains as mk dev stops, before it is killed. By then every client mk dev started
 * has stopped, so what is still open is a long-poll of a server that is gone, or a request of another terminal's mk on
 * this slot, which a kill cuts as a crash of the host would.
 */
const devApiStopWithin: Duration.Input = "500 millis";

export const devHost = Effect.fn("devHost")(function* (options: {
  /** What its development instances answer server-list pings with (`motdOf`). */
  readonly motd: string;
  readonly eula: boolean;
}) {
  const path = yield* Path.Path;
  const root = yield* home;
  const addresses = yield* devAddresses;
  const apiRuns = yield* listening(addresses.api);
  const api = yield* visibly("api", !apiRuns, localApi(path.join(root, "logs", `api-${addresses.api}.log`), addresses.api, devApiStopWithin));
  const relayRuns = yield* listening(addresses.irohRelay);
  const joins = yield* visibly("relay", !relayRuns, slotRelay(api, Option.none()));
  // Which networks it runs is the stack's: each network a stack declares at this API grants this host
  // (`Minekube.Network` in dev), so the host serves the networks that grant it, as the API says them live.
  const holder = yield* instancesHolder((yield* devDirectoriesIn(root)).instances);
  if (Option.isSome(holder) && holder.value.pid > 0 && (yield* alive(holder.value.pid))) {
    const pid = ` (process ${holder.value.pid})`;
    if (holder.value.dev) {
      yield* Console.log(`Another mk dev runs this slot's instances already${pid}; mk dev leaves them to it, and they get what its host grants, its project's MOTD included`);
    } else {
      yield* Console.log(`A host runs this slot's instances already (mk daemon --host)${pid}; mk dev leaves them to it`);
      yield* Console.error(`Warning: that host is no dev host, so the instances run as production does: you are no operator, / has no console there, none is a login server, and none shows <project> · <branch>`);
    }
  } else {
    // A dev host: it grants the instances' `development` (`granted`). Players reach them through the relay, so it
    // decides who can: the one started here listens on this machine only; one mk dev did not start may listen anywhere
    // (`mk relay --listen`), where anyone could take an operator's name. The login server role is the local API's own.
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom>();
    const development: DevelopmentGrant = {
      loopbackOnly: Option.isSome(joins),
      loginApi: Option.map(localPort(api), (port) => `http://localhost:${port}`),
      motd: options.motd,
      profiler: controlEnvironment({ ring: false }).pipe(
        Effect.mapError((error) => Host.HostError.make({ reason: `The profiler endpoint: ${error.message}` })),
        Effect.provideContext(services),
      ),
    };
    yield* visibly("host", true, serve({
      development,
      api,
      enrollmentFile: Option.none(),
      keyFile: Option.none(),
      relays: [],
      offlineMode: true,
      eula: options.eula,
      java: Option.none(),
    }).pipe(
      Effect.flatMap((host) => Effect.forkScoped(host.run.pipe(Effect.catch((error) => Console.error(`The process host stopped: ${error.message}`))))),
      Effect.catch((error) => Console.error(`The process host does not run: ${error.message}`)),
    ));
  }
  const relay = localJoin(addresses.relay);
  yield* Console.log(`The local relay is at ${relay}: players join a network of the stack at <network>.${relay}, as they will in production, and a login wakes a server that sleeps`);
  return { api, joins, relay };
});
