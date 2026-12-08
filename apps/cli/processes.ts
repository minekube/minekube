/**
 * The processes `mk dev` starts, as the system lists them: the ones a forced stop kills, the dev server a killed `mk dev`
 * left running, and the terminal given back however mk exits.
 */
import { Array, Duration, Effect, FileSystem, Option, Path, Schedule, Schema, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** A process as `ps` lists it. */
export interface Listed {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly command: string;
}

/** Parses `ps -A -o pid=,ppid=,pgid=,command=`. */
export const parseListing = (text: string): ReadonlyArray<Listed> =>
  Array.flatMap(String.split(text, "\n"), (line): ReadonlyArray<Listed> => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    return match === null ? [] : [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), command: match[4] ?? "" }];
  });

const listArgs = ["-A", "-o", "pid=,ppid=,pgid=,command="] as const;

/** The processes ps lists in `text`, but that ps itself. */
const listed = (text: string) => Array.filter(parseListing(text), (entry) => entry.command !== Array.join(["ps", ...listArgs], " "));

/** Every process on this machine. */
const listing = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const text = yield* spawner.string(ChildProcess.make("ps", listArgs, { stdin: "ignore" }));
  return listed(text);
});

/**
 * Of `all`, the processes under `root`, its children and theirs, whatever process group they lead (a client the
 * daemon started does): what it started, never what it handed over on purpose (`spared`, as the editor the `e` key
 * opens and the browser), nor what those started in turn.
 */
export const ownedBy = ({ all, root, spared }: { readonly all: ReadonlyArray<Listed>; readonly root: number; readonly spared: ReadonlySet<number> }): ReadonlyArray<Listed> => {
  const under = new Set([root]);
  // Parents come before their children in no order ps promises: until nothing more joins.
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of all) {
      if (!under.has(entry.pid) && !spared.has(entry.pid) && under.has(entry.ppid)) {
        under.add(entry.pid);
        grew = true;
      }
    }
  }
  return Array.filter(all, (entry) => entry.pid !== root && under.has(entry.pid));
};

/** What this process handed over on purpose: never stopped by it, not even by a forced stop. */
const handedOver = new Set<number>();

/**
 * Starts `command` as a program of its own, handed over (`ownedBy`): the editor, the browser, portless's proxy. `env` adds to mk's environment. Its own process group,
 * so no stop of mk reaches it, and never waited for. Its exit code, when it exits within `peek`, as a launcher does
 * that hands the work to an app already running; none when it runs on, as an editor that stays in the foreground.
 */
export const launch = ({ command, env, peek }: { readonly command: readonly [string, ...Array<string>]; readonly env?: Readonly<Record<string, string>>; readonly peek: Duration.Input }) =>
  Effect.gen(function* () {
    const child = yield* Effect.try({
      try: () => {
        const spawned = Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env: { ...process.env, ...env } });
        spawned.unref();
        return spawned;
      },
      catch: (error) => (error instanceof Error ? error.message : globalThis.String(error)),
    });
    handedOver.add(child.pid);
    return yield* Effect.promise(() => child.exited).pipe(Effect.timeoutOption(peek));
  });

/** The program's name of a `ps` command line: `java`, `workerd`, `minekube-relay`. */
const programOf = (command: string) => Option.getOrElse(Array.last(String.split(String.split(command, " ")[0] ?? "", "/")), () => command);

/** Sends `signal` to `pid`: whether it got there, a process that was gone not. */
export const signal = ({ pid, name }: { readonly pid: number; readonly name: "SIGTERM" | "SIGKILL" }) =>
  Effect.try({ try: () => process.kill(pid, name), catch: () => "gone" as const }).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

/** Whether `pid` runs. */
export const alive = (pid: number) =>
  Effect.try({ try: () => process.kill(pid, 0), catch: () => "gone" as const }).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

/**
 * A forced stop: kills at once every process this one started, its servers, the API and the relay, and those they
 * started, and says which. Nothing of another process, nor what it handed over on purpose (`ownedBy`).
 */
export const killOwned = Effect.gen(function* () {
  const all = yield* listing;
  const owned = ownedBy({ all, root: process.pid, spared: handedOver });
  const killed = yield* Effect.filter(owned, (entry) => signal({ pid: entry.pid, name: "SIGKILL" }), { concurrency: 1 });
  return killed.length === 0 ? "Forced stop" : `Forced stop: killed ${Array.join(Array.map(killed, (entry) => programOf(entry.command)), ", ")}`;
}).pipe(Effect.orElseSucceed(() => "Forced stop"));

/** The argument that marks a dev server's java as the one of `directory`, which `ps` shows. */
export const devServerMarker = (directory: string) => `-Dminekube.devserver=${directory}`;

/**
 * Minestom's switch for players who come by Minecraft's transfer, as the hub sends them; off by default. Paper's is
 * `accepts-transfers` in `server.properties`, Velocity's `advanced.accepts-transfers`.
 */
export const minestomAcceptsTransfers = "-Dminestom.accept-transfers=true";

/** The file in a dev server's directory that names its java and the mk that started it. */
export const pidFileName = "mk-dev.pid";

const PidFile = Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite, owner: Schema.Finite }));

/** Notes in `directory` that `pid` is its dev server, started by this process. */
export const notePid = ({ directory, pid }: { readonly directory: string; readonly pid: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* Schema.encodeEffect(PidFile)({ pid, owner: process.pid });
    yield* fs.writeFileString(path.join(directory, pidFileName), text);
  });

/**
 * Stops the process of `directory` that an `mk` killed outright (SIGKILL) left running, a dev server, the API or the
 * relay: the one its pid file names, when its command line still has `marker` (the dev server's marker of the
 * directory unless given) and the process that started it is gone (or another took its pid). SIGTERM, which Paper
 * answers by saving its world, then SIGKILL after `within`. Its pid when it stopped one.
 */
export const stopLeftover = ({ directory, marker, within }: { readonly directory: string; readonly marker?: string; readonly within?: Duration.Input }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs.readFileString(path.join(directory, pidFileName)).pipe(Effect.option);
    if (Option.isNone(text)) return Option.none<number>();
    const noted = yield* Schema.decodeEffect(PidFile)(text.value).pipe(Effect.option);
    if (Option.isNone(noted)) return Option.none<number>();
    const { pid } = noted.value;
    // The process of the pid file while its command line has the marker: a pid a process took since is no other's.
    const marked = Effect.map(listing, (all) =>
      Array.findFirst(all, (entry) => entry.pid === pid && String.includes(`${marker ?? devServerMarker(directory)} `)(`${entry.command} `)));
    const server = yield* marked;
    if (Option.isNone(server)) return Option.none<number>();
    // Its own mk still runs it: not left over.
    if (server.value.ppid === noted.value.owner && (yield* alive(noted.value.owner))) return Option.none<number>();
    yield* signal({ pid, name: "SIGTERM" });
    // Checked again before each look and before the kill: the pid may be another's by then.
    const gone = yield* marked.pipe(
      Effect.flatMap((found) => (Option.isSome(found) ? Effect.fail("running" as const) : Effect.void)),
      Effect.retry(Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: within ?? "60 seconds" }))),
      Effect.option,
    );
    const still = yield* marked;
    if (Option.isNone(gone) && Option.isSome(still)) yield* signal({ pid, name: "SIGKILL" });
    return Option.some(pid);
  }).pipe(Effect.orElseSucceed(() => Option.none<number>()));

// What gives the terminal back should mk exit while a screen of its own has it: the sequence that screen set, and raw
// mode off. One at a time, the screen that has the terminal; nothing once it gave it back itself.
let giveBack = "";
let hooked = false;

const restoreNow = () => {
  const sequence = giveBack;
  giveBack = "";
  Effect.runSync(Effect.ignore(Effect.try({
    try: () => {
      if (sequence !== "") process.stdout.write(sequence);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    },
    // A terminal already gone: nothing to give back.
    catch: () => "gone" as const,
  })));
};

/**
 * While this scope is open, an exit of mk by any path (`process.exit`, a crash, a signal it handles) first writes
 * `sequence` (the cursor shown again, the alternate screen left) and takes the terminal out of raw mode.
 */
export const givesBackOnExit = (sequence: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      giveBack = sequence;
      if (!hooked) {
        hooked = true;
        process.on("exit", restoreNow);
      }
    }),
    () => Effect.sync(() => void (giveBack = "")),
  );

/**
 * Ends mk at once: a third Ctrl-C, when a forced stop still did not end it. What it started is killed first, in this
 * very moment, as the forced stop that may still run would (`killOwned`); then the terminal is given back on exit.
 */
export const exitNow = (code: number) =>
  Effect.gen(function* () {
    const text = yield* Effect.sync(() => Bun.spawnSync(["ps", ...listArgs], { stdin: "ignore", stderr: "ignore" }).stdout.toString());
    yield* Effect.forEach(ownedBy({ all: listed(text), root: process.pid, spared: handedOver }), (entry) => signal({ pid: entry.pid, name: "SIGKILL" }), { concurrency: 1, discard: true });
    return yield* Effect.sync(() => process.exit(code));
  });

/** A terminal that closed (SIGHUP) stops `mk dev` as SIGTERM does; what it would print there goes nowhere. */
export const hangupStops = Effect.acquireRelease(
  Effect.sync(() => {
    const onHangup = () => {
      process.stdout.on("error", () => undefined);
      process.stderr.on("error", () => undefined);
      process.kill(process.pid, "SIGTERM");
    };
    process.on("SIGHUP", onHangup);
    return onHangup;
  }),
  (onHangup) => Effect.sync(() => void process.off("SIGHUP", onHangup)),
);
