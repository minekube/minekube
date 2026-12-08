/**
 * `mk dev`: Alchemy's `alchemy dev` on the project's stack (`alchemy.run.ts`), with what a stack needs on this machine
 * around it. The local API, the relay and the process host (`devHost`) run for as long as it does, the API granting its
 * own host to every network a stack declares in it, as production's default host would be; the project's own Alchemy
 * then builds, uploads and deploys every save of the game to the servers the stack declares, which the host runs.
 * Nothing of the project is read here: its stack is the configuration.
 *
 * What the session tells is one stream of typed events (`dev-events.ts`): Alchemy's own (`--log-format json`: what
 * each change plans and does to each resource), each server's log and state, and what the API, the relay and the host
 * say. A person at a terminal gets the full-screen view of them (`dev-tui/`), a coding agent, a pipe or `--plain` lines.
 */
import { devAddresses, devDirectoriesIn, devSlot, inSlot } from "@minekube/alchemy/DevSlot";
import { Array, Cause, Console, Effect, Fiber, FileSystem, Option, Path, PlatformError, Predicate, Queue, Schedule, Schema, Scope, Stream, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { format } from "node:util";
import { presentation } from "./audience.ts";
import { type Action, type Stopping, stoppingLine } from "./dev-session.ts";
import { type ClientShown, clientLine, type DevEvent, type Filter, filters, type InstanceStatus, type Log, type Session, stackEvent, stderrLevel } from "./dev-events.ts";
import * as DevTui from "./dev-tui/load.ts";
import { projectMotd } from "./development.ts";
import * as Editor from "./editor.ts";
import { ensureEula, eulaAccepted, eulaMissing } from "./eula.ts";
import { devHost, InstanceRcon, rconFile } from "./host.ts";
import { gamesFolder, install, minestomBundlesFolder, proxyBundlesFolder } from "./install-files.ts";
import { eachInstanceList } from "./instances.ts";
import { home } from "./installation.ts";
import { printEach } from "./lines.ts";
import { Output } from "./output.ts";
import { exitNow, hangupStops, killOwned, launch, notePid } from "./processes.ts";
import * as Project from "./project.ts";
import { rcon } from "./rcon.ts";
import { listening } from "./relay.ts";
import { slotFlag, followSlot } from "./slot.ts";
import { read } from "./stack-events.ts";
import { projectFor } from "./start.ts";
import { projectTypes } from "./types.ts";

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


/** A `Log` event of `from`. */
const log = (from: string, severity: Log["level"], text: string): DevEvent => ({ _tag: "Log", source: from, level: severity, text });

/** Where the session's events go. */
type Emit = (event: DevEvent) => void;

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

/** The runtime's line when it starts a bundle's revision: `Installed tui-game (3f2a91c0)`, or `Reloaded …` for a swap. */
export const swapLine = /\b(Installed|Reloaded) ([\w.-]+) \(([0-9a-f]{8})\)/u;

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

/** Paper's colors and formats (`§a`), which a console answer may carry. */
const unformatted = String.replace(/§[0-9a-fk-or]/giu, "");

/**
 * The console: sends `command` to a server of the stack on this machine, `target` as `network/name`, over the RCON the
 * process host gave it. Its answer, or why it went nowhere.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a command sent to a server: two plain arguments, no subject to pipe.
export const consoleSend = (target: string, command: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dirs = yield* directories;
    const text = yield* fs.readFileString(path.join(dirs.instances, target, rconFile)).pipe(
      Effect.mapError(() => `${target} has no console: a Minestom server has no RCON, and a Paper server gets one when the process host starts it`),
    );
    const settings = yield* Schema.decodeEffect(Schema.fromJsonString(InstanceRcon))(text).pipe(Effect.mapError(() => `${target}'s console settings are unreadable`));
    const answer = yield* rcon({ host: "127.0.0.1", port: settings.port, password: settings.password }, command);
    return unformatted(answer);
  }).pipe(Effect.mapError((error) => (typeof error === "string" ? error : `${target}: ${error.message}`)));

/** Where the process host writes a server's console: `<instances>/<network>/<name>/console.log`, each as `network/name`. */
const instanceConsoles = Effect.fn("instanceConsoles")(function* (instances: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const networks = yield* fs.readDirectory(instances).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const found = yield* Effect.forEach(networks, (network) =>
    fs.readDirectory(path.join(instances, network)).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map(Array.map((name) => ({ name: `${network}/${name}`, file: path.join(instances, network, name, "console.log") }))),
    ), { concurrency: 1 });
  return yield* Effect.filter(Array.flatten(found), ({ file }) => Effect.orElseSucceed(fs.exists(file), () => false));
});

/** What the session saw of the servers, for what it tells of them. */
interface Seen {
  readonly players: Map<string, number>;
}

/**
 * The console of every server the process host runs, as events: each line a `Log` of the server's `network/name`, and
 * the runtime's swaps as `Swapped`; from the moment `mk dev` found the server, and the servers that come later, as the
 * stack declares them.
 */
const followInstances = (instances: string, seen: Seen, emit: Emit) =>
  Effect.gen(function* () {
    const followed = new Set<string>();
    return yield* Effect.forever(Effect.gen(function* () {
      for (const { name, file } of yield* instanceConsoles(instances)) {
        if (followed.has(name)) continue;
        followed.add(name);
        let before: Log["level"] = "info";
        yield* Effect.forkScoped(tail(file, (raw) =>
          Effect.sync(() => {
            const line = serverLine({ line: raw, before });
            before = line.level;
            const swap = swapLine.exec(line.text);
            if (swap === null) return emit(log(name, line.level, line.text));
            const [, verb = "", bundle = "", revision = ""] = swap;
            emit({ _tag: "Swapped", server: name, bundle, revision, first: verb === "Installed", players: seen.players.get(name) ?? 0 });
          })));
      }
      yield* Effect.sleep("1 second");
    }));
  });

/**
 * Each server of each network the process host runs, as the API shows it, told each time what a view shows of it
 * changes. The networks are the directories the host keeps its servers in.
 */
const watchInstances = (api: string, instances: string, seen: Seen, emit: Emit) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const watched = new Set<string>();
    return yield* Effect.forever(Effect.gen(function* () {
      const entries = yield* fs.readDirectory(instances).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      // The host keeps its own files here too (`.host.pid`): a network is a directory named as the API names one.
      const networks = Array.filter(entries, (entry) => /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u.test(entry));
      for (const network of networks) {
        if (watched.has(network)) continue;
        watched.add(network);
        const last = new Map<string, string>();
        yield* Effect.forkScoped(eachInstanceList({ api, network, f: (list) =>
          Effect.sync(() => {
            for (const record of list.instances) {
              if (record._tag !== "Managed") continue;
              const name = `${network}/${record.name}`;
              const event: InstanceStatus = {
                _tag: "InstanceStatus",
                name,
                phase: record.phase,
                desired: record.desired,
                ...(record.reason === undefined ? {} : { reason: record.reason }),
                players: record.member?.load.players ?? 0,
                maxPlayers: record.member?.load.maxPlayers ?? 0,
                bundles: record.bundles ?? [],
              };
              seen.players.set(name, event.players);
              const key = `${event.phase}/${event.desired}/${event.reason ?? ""}/${event.players}/${event.maxPlayers}/${Array.join(event.bundles, ",")}`;
              if (last.get(name) !== key) emit(event);
              last.set(name, key);
            }
          }) }).pipe(
          // Watched anew well before the token it was opened with expires (10 minutes): each watch takes a new one.
          Effect.timeoutOption("8 minutes"),
          Effect.tapError((error) => Effect.sync(() => emit(log("dev", "warn", `mk dev does not see the servers of ${network}: ${error.message}`)))),
          Effect.retry(Schedule.spaced("5 seconds")),
          Effect.forever,
          Effect.ignore,
        ));
      }
      yield* Effect.sleep("2 seconds");
    }));
  });

/** What `mk dev` takes. */
export interface DevOptions {
  /** Whether the Minecraft EULA is accepted for the Paper servers its host runs, and remembered on this machine. */
  readonly eula: boolean;
  readonly slot: Option.Option<number>;
}

/** What `mk dev` shows of its session: which plain lines, and whether plain where a person would get the full-screen view. */
export interface Showing {
  readonly logs: Filter;
  readonly plain: boolean;
}

/**
 * The environment the project's Alchemy runs with: the local API of this slot, which the stack's providers call, and
 * the slot itself, so everything it starts (the API's address, the dev ports) is this slot's, and the Minekube home
 * `mk` uses, so the stack finds the same sessions and keys whichever copy of the SDK it runs.
 */
const stackEnvironment = Effect.fn("stackEnvironment")(function* (api: string) {
  const slot = yield* devSlot;
  return { MINEKUBE_API: api, MINEKUBE_DEV_SLOT: `${slot}`, MINEKUBE_HOME: yield* home, NO_COLOR: "1" };
});

/** The level of a line Alchemy printed that is no event: an error where it says so. */
const alchemyLevel = (line: string): Log["level"] => (/\b(error|failed|exception)\b/iu.test(line) ? "error" : /\bwarn(ing)?\b/iu.test(line) ? "warn" : "info");

/** What the stack's deployment says as it builds in dev: `Deploy/Dev: game built: test-paper runs version 3f2a91c0d1e2 on …`. */
const builtIn = /\bbuilt: ([a-z0-9][-a-z0-9]*) runs version\b/u;

/**
 * `alchemy dev` of the stack in `root`, until it ends or this scope closes, which stops it as Ctrl-C does. Its
 * `--log-format json` lines are the stack's events; anything else it prints is a line of `stack`.
 */
const alchemyDev = Effect.fn("alchemyDev")(function* (root: string, api: string, emit: Emit, announce: (network: string) => void) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const bin = yield* Project.alchemyBin(root);
  const environment = yield* stackEnvironment(api);
  const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [bin, "dev", "--stage", "local", "--log-format", "json"], {
    cwd: root,
    env: environment,
    extendEnv: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // The signal of Ctrl-C: Alchemy tears the stack's dev resources down for it, and says each as it does.
    killSignal: "SIGINT",
    forceKillAfter: "30 seconds",
  }));
  const each = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
    Stream.runForEach(Stream.splitLines(Stream.decodeText(stream)), (line) =>
      Effect.sync(() => {
        const text = String.trimEnd(Bun.stripANSI(line));
        if (text === "") return;
        const said = read(text);
        switch (said._tag) {
          case "Event":
            return emit(stackEvent(said.event));
          case "Log": {
            // What the deployment says of its build names the network the stack's servers are in: the one players join.
            const network = builtIn.exec(said.text)?.[1];
            if (network !== undefined) announce(network);
            return emit(log("stack", said.level, said.text));
          }
          case "Raw":
            return emit(log("stack", alchemyLevel(said.text), said.text));
          case "Ignored":
            return;
        }
      })).pipe(Effect.ignore);
  yield* Effect.forkScoped(each(handle.stderr));
  yield* each(handle.stdout);
  const code = yield* handle.exitCode;
  if (code !== 0) emit(log("dev", "error", `alchemy dev ended with exit code ${code}`));
});

/** A `Console` that tells each line as a `Log` event of `from`, or of the part it is about, instead of printing it. */
const consoleOf = (from: string, emit: Emit, named: ReadonlyArray<string>): Console.Console => {
  const to = (severity: Log["level"]) => (...args: ReadonlyArray<unknown>) => {
    const text = format(...args);
    // A line about one of `named` (`✓ host stopped (0.2 s)`) is that one's line.
    const about = /^✓ ([\w.-]+) stopped\b/u.exec(text)?.[1];
    const source = about !== undefined && Array.contains(named, about) ? about : from;
    emit(log(source, severity === "error" ? stderrLevel(text) : severity, text));
  };
  const nothing = () => undefined;
  return {
    assert: nothing, clear: nothing, count: nothing, countReset: nothing, group: nothing, groupCollapsed: nothing, groupEnd: nothing,
    time: nothing, timeEnd: nothing, timeLog: nothing,
    debug: to("info"), dir: to("info"), dirxml: to("info"), info: to("info"), log: to("info"), table: to("info"), trace: to("info"),
    warn: to("warn"), error: to("error"),
  };
};

/** The session's parts, telling `emit` what happens, until the stack's Alchemy ends or the effect is interrupted, which stops them all. */
const running = Effect.fn("running")(function* (directory: string, options: DevOptions, seen: Seen, emit: Emit) {
  const path = yield* Path.Path;
  const root = yield* Project.find(directory);
  const accepted = options.eula ? yield* ensureEula(true) : yield* eulaAccepted;
  if (!accepted) emit(log("dev", "warn", eulaMissing));
  const dirs = yield* directories;
  const motd = yield* projectMotd({ project: path.basename(root), root });
  const local = yield* devHost({ motd, eula: accepted });
  const base: Session = { _tag: "Session", project: path.basename(root), root, stage: "local", api: local.api, joins: local.relay };
  emit(base);
  // The network of the stack's servers, once the stack says it: the one players join.
  let announced = "";
  const announce = (network: string) => {
    if (network === announced) return;
    announced = network;
    emit({ ...base, network });
  };
  // The types of the versions the stack names, so the editor and `bun run check` see what its servers run; the agent's devtools are this slot's.
  yield* projectTypes(root).pipe(Effect.catch((error) => Effect.sync(() => emit(log("dev", "warn", `No platform types: ${error.message}`)))));
  yield* followSlot(root).pipe(Effect.ignore);
  yield* Effect.forkScoped(followInstances(dirs.instances, seen, emit));
  yield* Effect.forkScoped(watchInstances(local.api, dirs.instances, seen, emit));
  yield* alchemyDev(root, local.api, emit, announce);
}, Effect.scoped);

/** The game's entry file of the project in `root`, relative to it, if it has the one `mk init` makes. */
const entryOf = Effect.fn("entryOf")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entry = path.join("src", "game.ts");
  return (yield* fs.exists(path.join(root, entry))) ? Option.some(entry) : Option.none<string>();
});

/** Opens `page` in the browser: that it did, or where to open it. */
const opened = (page: string) =>
  Effect.gen(function* () {
    // Handed over, as the editor is: xdg-open may become the browser, which no stop of mk dev may reach.
    const command: readonly [string, ...Array<string>] = process.platform === "darwin" ? ["open", page] : process.platform === "win32" ? ["cmd", "/c", "start", "", page] : ["xdg-open", page];
    const code = yield* launch({ command, peek: "5 seconds" });
    return Option.match(code, { onNone: () => `Opening ${page}`, onSome: (exit) => (exit === 0 ? `Opened ${page}` : `Open ${page} in a browser`) });
  }).pipe(Effect.orElseSucceed(() => `Open ${page} in a browser`));

/** `mk` itself, as this process runs it: Bun and the script, the checkout's `cli.ts` or a release's bundle. */
const mk = (args: ReadonlyArray<string>) => [process.execPath, ...Array.filter([process.argv[1]], Predicate.isNotUndefined), ...args] as const;

/** `mk <args>` in `cwd`, each line it prints as a `Log` event of `label`, until it exits or the stream ends. */
const mkLines = (label: string, args: ReadonlyArray<string>, cwd: string): Stream.Stream<DevEvent, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Stream.unwrap(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const [command, ...rest] = mk(args);
    // In mk dev's process group: a terminal that closes, or a forced stop, ends it with mk dev.
    const handle = yield* spawner.spawn(ChildProcess.make(command, rest, { cwd, stdin: "ignore", detached: false, env: { NO_COLOR: "1" }, extendEnv: true }));
    const lines = handle.all.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.map((text) => log(label, /\b(error|failed|cannot|can't)\b/iu.test(text) ? "error" : "info", text)),
    );
    const exited = Stream.fromEffect(Effect.map(handle.exitCode, (code) => log(label, code === 0 ? "info" : "error", `mk ${Array.join(args, " ")} exited with code ${code}`)));
    return Stream.concat(lines, exited);
  })).pipe(Stream.catch((error) => Stream.make(log(label, "error", error.message))));

/**
 * `mk daemon` in `cwd` until the scope closes, its pid noted in `pidIn`, its output in `file` rather than the lines: the
 * clients it runs say everything there again, which `mk client` streams already.
 */
const daemonLogged = ({ cwd, pidIn, log: file }: { readonly cwd: string; readonly pidIn: string; readonly log: string }) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    const [command, ...rest] = mk(["daemon"]);
    const handle = yield* spawner.spawn(ChildProcess.make(command, rest, { cwd, stdin: "ignore", detached: false, env: { NO_COLOR: "1" }, extendEnv: true }));
    yield* notePid({ directory: pidIn, pid: handle.pid });
    yield* Stream.run(handle.all, fs.sink(file, { flag: "a" })).pipe(Effect.catch(() => Stream.runDrain(handle.all)));
    yield* handle.exitCode;
  })).pipe(Effect.ignore);

/** Waits until something listens on `port`, for at most 2 minutes. */
const listeningWithin = (port: number) =>
  listening(port).pipe(
    Effect.flatMap((up) => (up ? Effect.void : Effect.fail("not yet" as const))),
    Effect.retry(Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "2 minutes" }))),
    Effect.option,
  );

/**
 * What the keys of the full-screen view start: `c`, a client that joins, and `p`, a profile of the server that holds the
 * slot's profiler endpoint (the first the dev host started). `scope` is mk dev's own: the daemon lives in it, not in the key's.
 */
const keyActions = (root: string, scope: Scope.Scope): ReadonlyArray<Action<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>> => [
  {
    key: "c",
    starting: "Starting a Minecraft client that joins the session (mk client), its window shown",
    // Runs as long as the client: once it exits (its window closed), `c` starts another.
    run: (current) =>
      Stream.unwrap(Effect.gen(function* () {
        const server = Option.getOrUndefined(Option.flatMapNullishOr(current, (shown) => shown.joins));
        if (server === undefined) return Stream.make(log("client", "warn", "Nothing to join yet: the session is still starting"));
        const { daemon } = yield* devAddresses;
        const path = yield* Path.Path;
        const minekubeHome = yield* home;
        const daemonLog = path.join(minekubeHome, "logs", `daemon-${daemon}.log`);
        // The client runs in the daemon of this slot: started here when none runs, and stopped with mk dev, not with the client.
        const daemonRuns = yield* listening(daemon);
        const { clients } = yield* directories;
        yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeDirectory(clients, { recursive: true }));
        return clientRun({
          name: "Dev",
          daemonRuns,
          startDaemon: Effect.forkIn(daemonLogged({ cwd: root, pidIn: clients, log: daemonLog }), scope),
          daemonUp: Effect.map(listeningWithin(daemon), Option.isSome),
          client: mkLines("client", ["client", "--name", "Dev", "--server", server, "--show-window"], root),
          daemonLog,
        });
      })).pipe(Stream.catch((error) => Stream.make(log("client", "error", error.message)))),
  },
  {
    key: "p",
    starting: "Profiling the stack's first server for 15 s (mk profile run): do what you want to measure now",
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
        if (!daemonRuns) yield* Effect.forkIn(daemonLogged({ cwd: root, pidIn: clients, log: daemonLog }), scope);
        const up = yield* listeningWithin(daemon);
        if (Option.isNone(up)) return Stream.make(log("profile", "error", `The daemon did not start within 2 minutes; see ${daemonLog}`));
        return mkLines("profile", ["profile", "run"], root);
      })).pipe(Stream.catch((error) => Stream.make(log("profile", "error", error.message)))),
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

/** How `mk dev` ends the session it started: the fiber of its parts is interrupted, and the stream of events ends after. */
const sessionStream = (queue: Queue.Queue<DevEvent, Cause.Done>) => Stream.fromQueue(queue);

/** `mk dev` in its slot: the EULA asked first, then the session, in the full-screen view or as plain lines. */
const devSession = Effect.fn("devSession")(function* (directory: string, options: DevOptions & Showing) {
  const root = yield* Project.find(directory);
  yield* hangupStops;
  const shown = yield* presentation(options);
  // The EULA once for every Paper server the host runs: asked here, before the session has the terminal.
  const accepted = yield* eulaAccepted;
  const eula = accepted || (yield* ensureEula(options.eula).pipe(Effect.orElseSucceed(() => false)));
  const queue = yield* Queue.unbounded<DevEvent, Cause.Done>();
  const emit: Emit = (event) => void Queue.offerUnsafe(queue, event);
  const seen: Seen = { players: new Map() };
  const scope = yield* Scope.Scope;
  // The parts run in a fiber of their own, so asking to stop interrupts them, each saying when it has stopped, while the
  // events go on to the view; the stream ends once they have.
  const parts = yield* Effect.forkDetach(
    running(directory, { ...options, eula }, seen, emit).pipe(
      // Steps (a type generation, a host's setup) as lines of the session, never a spinner over it.
      Effect.updateService(Output, (output) => ({ ...output, interactive: false, color: false })),
      Effect.provideService(Console.Console, consoleOf("dev", emit, ["api", "relay", "host"])),
      Effect.catch((error) => Effect.sync(() => emit(log("dev", "error", error.message)))),
      Effect.ensuring(Queue.end(queue)),
    ),
  );
  const stopping: Stopping<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> = {
    request: Effect.asVoid(Fiber.interrupt(parts)),
    force: killOwned,
  };
  const events = sessionStream(queue);
  if (shown.view === "plain") return yield* printUntilStopped(events, options.logs, stopping);
  const found = yield* Editor.detect;
  const watched = events;
  const open = (editor: Editor.Editor) => Editor.open({ editor, folder: root });
  // Where OpenTUI cannot load or take the terminal, the plain lines show the session, saying why once.
  const inLines = (unavailable: DevTui.TuiUnavailable) =>
    Effect.andThen(Console.error(`mk dev: ${unavailable.reason}; showing lines`), printUntilStopped(watched, options.logs, stopping));
  const tui = yield* Effect.result(DevTui.load);
  if (tui._tag === "Failure") return yield* inLines(tui.failure);
  const entry = yield* entryOf(root);
  const told = yield* tui.success.run(watched, {
    actions: keyActions(root, scope),
    stopping,
    send: consoleSend,
    open: opened,
    editor: {
      found,
      open,
      remember: (editor) => Editor.remember(editor).pipe(Effect.ignore),
      terminal: yield* Editor.inTerminal,
    },
    root,
    entry,
  });
  // What stopping told stays on the screen the view gave back, as the lines it would have printed.
  const { color } = yield* Output;
  yield* Effect.forEach(told, (event) => printEach({ filter: "all", color })(event), { concurrency: 1, discard: true });
});

/**
 * `mk dev` of the project in `directory`, in the dev slot `options.slot` picks, until stopped: the local API, the
 * relay and the process host, then the project's `alchemy dev`. Ctrl-C stops Alchemy first, which stops its dev
 * resources, and then each part mk started, each saying when it has.
 */
export const develop = Effect.fn("develop")(function* (directory: string, options: DevOptions & Partial<Showing>) {
  const given = { ...options, logs: options.logs ?? "default", plain: options.plain ?? false };
  return yield* Option.match(options.slot, { onNone: () => devSession(directory, given), onSome: (slot) => inSlot(devSession(directory, given), slot) });
}, Effect.scoped);

const rootArgument = Argument.String("root").pipe(
  Argument.withDefault("."),
  Argument.withDescription("The project: the directory with its alchemy.run.ts."),
);

export const devCommand = Command.make("dev", {
  root: rootArgument,
  eula: Flag.Boolean("accept-eula").pipe(Flag.withDefault(false), Flag.withDescription(
    "Accept the Minecraft EULA (https://aka.ms/MinecraftEULA) for the Paper servers the process host runs, and remember it on this machine, as mk eula accept does. A person at a terminal is asked instead.",
  )),
  logs: Flag.Literals("logs", filters).pipe(Flag.withDefault("default" as Filter), Flag.withDescription(
    "Which plain lines show (--plain, a pipe, a coding agent): default (all but the API's, the relay's and the process host's routine lines), all, server (the stack's servers) or stack (what Alchemy says of the stack). The full-screen view has a tab for each source instead.",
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
  Command.withShortDescription("Run the project's stack with alchemy dev"),
  Command.withDescription(
    "Run alchemy dev on the project's stack (alchemy.run.ts), the project's own Alchemy, against a Minekube API on this machine. " +
      "The local API and relay start unless they run, and the process host runs the stack's servers as processes on this machine, " +
      "so a server of the stack starts, and a save of the game builds it, uploads a new version and deploys it to those servers, which swap it in, players connected.\n\n" +
      "A person at a terminal gets a full-screen view: the stack's resources with what each change plans and does to them, each server's state, what to do next, " +
      "and the log with a tab for each source; its keys: c a client, p a profile of the stack's first server, / a server's console, ←→ the log's tabs, f find, ! only errors, e the editor, o the docs, y copy the join address, ? every key, x quit. " +
      "A coding agent, a pipe and --plain get what each part says as lines with its name in front: stack (Alchemy), dev, each server's log by its network/name, api, relay and host; a swap as one line. " +
      "Ctrl-C stops Alchemy first, which stops its dev resources, then each part mk started, each saying when it has; a second Ctrl-C forces it, a third ends mk at once.\n\n" +
      "The dev slot (--slot or MINEKUBE_DEV_SLOT) picks the ports and the directories.\n\n" +
      "Without a project in the folder, mk asks a person for a name and a folder and creates a game there, as mk init does; --init creates it in the folder named, new or empty, without asking.",
  ),
  Command.withExamples([
    { command: "mk dev", description: "Develop the project here; without a project, create one" },
    { command: "mk dev ../my-game", description: "Develop another project" },
    { command: "mk dev --init my-game", description: "Create the game my-game, then develop it" },
    { command: "mk dev --plain --logs stack", description: "Print only what Alchemy says of the stack, as plain lines" },
  ]),
);
