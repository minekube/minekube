/**
 * The processes `mk dev` owns: what a forced stop kills (and what it leaves), the dev server a killed `mk dev` left
 * running, and the terminal given back when mk exits at once.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, type Layer, Option, Path, Schedule, Schema, type Scope, Stream, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ownSlotApi } from "./minekube-api.ts";
import { alive, devServerMarker, launch, type Listed, ownedBy, parseListing, pidFileName, stopLeftover } from "./processes.ts";

// oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof BunServices.layer>>) => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)));

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** Until `check` holds, for at most 10 seconds. */
const eventually = <E, R>(reason: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.flatMap(check, (ok) => (ok ? Effect.void : Effect.fail(Waiting.make({ reason })))).pipe(
    Effect.retry({ schedule: Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "10 seconds" })), while: Schema.is(Waiting) }),
  );

/** The output of `command` run to its end. */
const output = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, stdin: "ignore" }));
    const [text] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode], { concurrency: 2 });
    return text;
  }));

/** A script beside this test, so it resolves `effect` as the test does, which imports `./processes.ts`. */
const script = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".processes-" });
    const file = path.join(dir, "script.ts");
    yield* fs.writeFileString(file, String.replaceAll("PROCESSES", `"${path.join(import.meta.dir, "processes.ts")}"`)(source));
    return { dir, file };
  });

describe("what mk owns", () => {
  const listed: ReadonlyArray<Listed> = parseListing(`
      1     0     1 /sbin/launchd
    100     1   100 -zsh
    200   100   200 mise exec -- bun cli.ts dev
    201   200   200 bun cli.ts dev
    300   201   200 java -Dminekube.devserver=/dev/server-0 -jar paper.jar
    301   201   200 workerd serve config.capnp
    302   300   200 /bin/sh helper
    400   201   400 zed /game
    401   400   400 zed helper
    500   100   500 java of another mk
    600   201   200 bun cli.ts daemon
    601   600   601 java of the daemon's client
  `);

  test("ps lines read as processes", () => {
    expect(listed.length).toBe(12);
    expect(listed[4]).toEqual({ pid: 300, ppid: 201, pgid: 200, command: "java -Dminekube.devserver=/dev/server-0 -jar paper.jar" });
  });

  test("are all the processes under mk, of any process group: never mk's parents, another mk's, or what it handed over", () => {
    const spared = new Set([400]);
    expect(Array.map(ownedBy({ all: listed, root: 201, spared }), (entry) => entry.pid)).toEqual([300, 301, 302, 600, 601]);
    expect(ownedBy({ all: listed, root: 999, spared })).toEqual([]);
  });

  test("a forced stop kills them all at once, the ones they started too, and leaves what it handed over", () =>
    run(Effect.gen(function* () {
      const { dir, file } = yield* script(`
import { BunServices } from "@effect/platform-bun";
import { Console, Effect } from "effect";
import { killOwned, launch } from PROCESSES;
const program = Effect.gen(function* () {
  const own = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
  const shell = Bun.spawn(["sh", "-c", "sleep 60 & echo $! > grandchild.pid; wait"], { stdout: "ignore", stderr: "ignore" });
  // As the client the daemon starts: a process group of its own, but started here.
  const grouped = Bun.spawn(["sleep", "62"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  // As the editor: handed over.
  yield* launch({ command: ["sh", "-c", "echo $$ > handed.pid; exec sleep 61"], peek: "10 millis" });
  yield* Effect.sleep("500 millis");
  const said = yield* killOwned;
  yield* Console.log(JSON.stringify({ own: own.pid, shell: shell.pid, grouped: grouped.pid, said }));
  process.exit(0);
});
Effect.runFork(program.pipe(Effect.provide(BunServices.layer)));
`);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const text = yield* output(process.execPath, [file], dir);
      const reported = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ own: Schema.Int, shell: Schema.Int, grouped: Schema.Int, said: Schema.String })))(String.trim(text));
      const pidIn = (name: string) => Effect.map(fs.readFileString(path.join(dir, name)), (written) => Number.parseInt(String.trim(written), 10));
      const grandchild = yield* pidIn("grandchild.pid");
      const handed = yield* pidIn("handed.pid");
      expect(reported.said).toMatch(/^Forced stop: killed (sleep|sh)(, (sleep|sh)){3}$/u);
      for (const pid of [reported.own, reported.shell, grandchild, reported.grouped]) {
        const gone = Effect.map(alive(pid), (up) => !up);
        yield* eventually(`${pid} still runs`, gone);
      }
      const handedRuns = yield* alive(handed);
      expect(handedRuns).toBe(true);
      process.kill(handed, "SIGKILL");
    })), 30_000);
});

const PidFile = Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite, owner: Schema.Finite }));

describe("which left-over API mk stops", () => {
  test("only its own slot's: an --api at another slot's port never stops that one", () => {
    expect(ownSlotApi({ port: 4776 + 500, slot: 5 })).toEqual(Option.some(5));
    expect(ownSlotApi({ port: 4776, slot: 5 })).toEqual(Option.none());
    expect(ownSlotApi({ port: 4776 + 300, slot: 5 })).toEqual(Option.none());
    // A port of no slot, as a test's.
    expect(ownSlotApi({ port: 4778, slot: 0 })).toEqual(Option.none());
  });
});

describe("what mk hands over", () => {
  test("runs on, the browser or the editor, after the scope that started it closed, and says how a quick one ended", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "launch-" });
      const pidFile = path.join(dir, "browser.pid");
      // As xdg-open that becomes the browser: it runs on.
      const code = yield* Effect.scoped(launch({ command: ["sh", "-c", `echo $$ > "$0"; exec sleep 30`, pidFile], peek: "300 millis" }));
      expect(code).toEqual(Option.none());
      const written = yield* fs.readFileString(pidFile);
      const pid = Number.parseInt(String.trim(written), 10);
      yield* Effect.sleep("1 second");
      const runs = yield* alive(pid);
      expect(runs).toBe(true);
      process.kill(pid, "SIGKILL");
      // As open on macOS: it hands the page over and exits.
      const quick = yield* launch({ command: ["sh", "-c", "exit 4"], peek: "5 seconds" });
      expect(quick).toEqual(Option.some(4));
    })), 20_000);
});

describe("a dev server a killed mk left running", () => {
  /** A dev server's stand-in: marked for `directory` in its command line, and stops at SIGTERM, as Paper does. */
  const fakeServer = (directory: string) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return yield* spawner.spawn(ChildProcess.make("sh", ["-c", "trap 'exit 0' TERM; while :; do sleep 0.05; done", devServerMarker(directory)], { stdin: "ignore", detached: false }));
    });
  /** A pid no process has any more. */
  const gonePid = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(ChildProcess.make("true", [], { stdin: "ignore" }));
    yield* handle.exitCode;
    return handle.pid;
  }).pipe(Effect.scoped);

  test("is stopped when its pid file names it and its owner is gone; one its owner still runs, or of another directory, is not", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "dev-server-" });
      const note = (into: string, pid: number, owner: number) =>
        Effect.flatMap(Schema.encodeEffect(PidFile)({ pid, owner }), (text) => fs.writeFileString(path.join(into, pidFileName), text));
      const server = yield* fakeServer(directory);
      // Give its trap a moment to be set.
      yield* Effect.sleep("200 millis");
      const gone = yield* gonePid;

      // Its owner, this process, runs it still.
      yield* note(directory, server.pid, process.pid);
      const owned = yield* stopLeftover({ directory });
      expect(owned).toEqual(Option.none());
      // The pid file of another directory's server.
      const other = yield* fs.makeTempDirectoryScoped({ prefix: "dev-server-other-" });
      yield* note(other, server.pid, gone);
      const elsewhere = yield* stopLeftover({ directory: other });
      expect(elsewhere).toEqual(Option.none());
      const runs = yield* alive(server.pid);
      expect(runs).toBe(true);

      // Its owner killed outright.
      yield* note(directory, server.pid, gone);
      const stopped = yield* stopLeftover({ directory, within: "5 seconds" });
      expect(stopped).toEqual(Option.some(server.pid));
      yield* eventually("the left-over server still runs", Effect.map(alive(server.pid), (up) => !up));
    })), 30_000);

  test("that does not stop at SIGTERM is killed once its time is up", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "dev-server-stuck-" });
      const server = yield* spawner.spawn(ChildProcess.make("sh", ["-c", "trap '' TERM; while :; do sleep 0.05; done", devServerMarker(directory)], { stdin: "ignore", detached: false }));
      yield* Effect.sleep("200 millis");
      const gone = yield* gonePid;
      const text = yield* Schema.encodeEffect(PidFile)({ pid: server.pid, owner: gone });
      yield* fs.writeFileString(path.join(directory, pidFileName), text);
      const stopped = yield* stopLeftover({ directory, within: "1 second" });
      expect(stopped).toEqual(Option.some(server.pid));
      yield* eventually("the stuck server still runs", Effect.map(alive(server.pid), (up) => !up));
    })), 30_000);
});

describe("the terminal", () => {
  /** Runs `command` in a pseudo-terminal of its own, and what it printed there. */
  const inTerminal = (command: string, cwd: string) =>
    process.platform === "darwin" ? output("script", ["-q", "/dev/null", "sh", "-c", command], cwd) : output("script", ["-qec", command, "/dev/null"], cwd);

  test("is given back, raw mode off and the cursor shown, when mk exits at once from a screen of its own", () =>
    run(Effect.gen(function* () {
      const { dir, file } = yield* script(`
import { Effect } from "effect";
import { exitNow, givesBackOnExit } from PROCESSES;
process.stdin.setRawMode(true);
const give = process.argv[2] === "give";
Effect.runFork(Effect.scoped(Effect.gen(function* () {
  if (give) yield* givesBackOnExit("[given back]\\n");
  yield* exitNow(130);
})));
`);
      const given = yield* inTerminal(`${process.execPath} ${file} give; stty -a`, dir);
      expect(given).toContain("[given back]");
      expect(given).toMatch(/[^-]icanon/u);
      // A screen that gave the terminal back itself leaves nothing to write.
      const kept = yield* inTerminal(`${process.execPath} ${file} keep; stty -a`, dir);
      expect(kept).not.toContain("[given back]");
    })), 30_000);
});
