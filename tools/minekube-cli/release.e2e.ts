// The Minekube CLI as someone outside this repo gets it: the distribution built from this checkout
// (`bun run dist`), served over HTTP as MINEKUBE_DIST, the CLI installed from it with `bun add -g` into a
// temporary HOME, then `mk init` (which generates the types of the newest Paper with the distribution's generator),
// `mk server --accept-eula` until Paper is done, `mk dev .` until the game is installed, and the project's check
// with those types. Nothing comes from the checkout but the distribution: GraalVM, Paper and the runtime are
// downloaded and verified as for any user.
// Local only, `bun run test:release`: it runs the dev server's ports (25569, RCON 25575, or as MINEKUBE_DEV_SLOT
// moves them, which the released mk reads too), so stop `mk server` of that slot first. Downloads about 1 GB into a
// fresh temporary HOME: GraalVM (338 MB), Paper and its libraries, and the project's npm packages.
import { BunServices } from "@effect/platform-bun";
import { devAddresses } from "@minekube/vite/DevSlot";
import { expect, test } from "bun:test";
import { Array, Clock, Console, type Duration, Effect, FileSystem, Path, Ref, Schedule, Schema, Stream, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class Failed extends Schema.TaggedError<Failed, { readonly brand: unique symbol }>()("Failed", { message: Schema.String }) {}

/** The time since `since`, in seconds. */
const secondsSince = (since: number) => Effect.map(Clock.currentTimeMillis, (now) => `${((now - since) / 1000).toFixed(1)} s`);

const root = `${import.meta.dir}/../..`;

const listening = (port: number) =>
  Effect.tryPromise({
    try: () => Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }),
    catch: () => Failed.make({ message: `Nothing listens on port ${port}` }),
  }).pipe(
    Effect.map((socket) => {
      socket.end();
      return true;
    }),
    Effect.orElseSucceed(() => false),
  );

/** Runs `args` in `cwd` with `env` to its end, its output passed through; fails unless it exits with 0. */
const run = Effect.fn("run")(function* (label: string, args: ReadonlyArray<string>, cwd: string, env: Record<string, string | undefined>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const started = yield* Clock.currentTimeMillis;
  const [command, ...rest] = args;
  const code = yield* spawner.exitCode(ChildProcess.make(command, rest, { cwd, env, extendEnv: false, stdin: "ignore", stdout: "inherit", stderr: "inherit" }));
  if (code !== 0) return yield* Failed.make({ message: `${label} exited with ${code}` });
  const took = yield* secondsSince(started);
  yield* Console.log(`[release] ${label}: ${took}`);
});

/** Starts `args` until the scope closes, its output passed through and kept, to wait for a line. */
const start = Effect.fn("start")(function* (label: string, args: ReadonlyArray<string>, cwd: string, env: Record<string, string | undefined>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [command, ...rest] = args;
  const handle = yield* spawner.spawn(ChildProcess.make(command, rest, { cwd, env, extendEnv: false, stdin: "pipe" }));
  const output = yield* Ref.make("");
  yield* Effect.forkScoped(handle.all.pipe(
    Stream.decodeText(),
    Stream.runForEach((text) => Effect.andThen(Ref.update(output, (all) => all + text), Effect.sync(() => process.stdout.write(String.replace(text, /^(?=.)/gm, `[${label}] `))))),
  ));
  const waitFor = (pattern: RegExp, timeout: Duration.Input) =>
    Ref.get(output).pipe(
      Effect.map((all) => pattern.exec(all)),
      Effect.filterOrFail((match) => match !== null, () => Failed.make({ message: `${label} printed no ${pattern} yet` })),
      Effect.retry(Schedule.spaced("500 millis")),
      Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(Failed.make({ message: `${label} printed no ${pattern} in time` })) }),
      Effect.map((match) => match[0]),
    );
  return { handle, waitFor, output: Ref.get(output) };
});

/** Loads every chunk of the installed CLI, then draws a frame with OpenTUI in memory, as its native library loads. */
const tuiLoads = Array.join([
  "const chunks = require(\"node:fs\").readdirSync(\".\").filter((name) => name.startsWith(\"chunk-\"));",
  "Promise.all(chunks.map((name) => import(\"./\" + name)))",
  "  .then(() => import(\"@opentui/core/testing\"))",
  "  .then((testing) => testing.createTestRenderer({ width: 20, height: 5 }))",
  "  .then((setup) => setup.renderer.destroy());",
], "\n");

test("a released mk creates a game, runs the dev server and installs the game, outside the repo", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { server: ports } = yield* devAddresses;
    for (const port of [ports.port, ports.rconPort]) {
      if (yield* listening(port)) return yield* Failed.make({ message: `Port ${port} is taken: stop the dev server (mk server) first.` });
    }
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-release-" });
    const dist = path.join(temporary, "dist");
    yield* run("bun run dist", [process.execPath, "tools/minekube-cli/release.ts", dist], root, { ...process.env });
    const [build] = yield* fs.readDirectory(dist);

    const context = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(context);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) =>
        runPromise(Effect.gen(function* () {
          const file = Bun.file(path.join(dist, decodeURIComponent(new URL(request.url).pathname)));
          return (yield* Effect.promise(() => file.exists())) ? new Response(file) : new Response("Not found", { status: 404 });
        })) })),
      (served) => Effect.promise(() => served.stop(true)),
    );
    const home = path.join(temporary, "home");
    const work = path.join(temporary, "work");
    const bunInstall = path.join(temporary, "bun");
    for (const directory of [home, work]) yield* fs.makeDirectory(directory, { recursive: true });
    // A machine without the checkout: its own HOME (so ~/.minekube and Bun's cache are new), no MINEKUBE_HOME.
    const { MINEKUBE_HOME: _home, MINEKUBE_DIST: _dist, ...inherited } = process.env;
    const env = {
      ...inherited,
      HOME: home,
      BUN_INSTALL: bunInstall,
      MINEKUBE_DIST: `http://127.0.0.1:${server.port}`,
      PATH: `${bunInstall}/bin:${inherited.PATH}`,
    } as Record<string, string>;
    const mk = path.join(bunInstall, "bin/mk");

    yield* run("bun add -g minekube-cli.tgz", [process.execPath, "add", "-g", `${env.MINEKUBE_DIST}/${build}/minekube-cli.tgz`], work, env);
    // mk dev's full-screen view, as a person at a terminal gets it: its chunks load, OpenTUI's native library with them.
    const installedCli = path.join(bunInstall, "install/global/node_modules/@minekube/cli");
    yield* run("the full-screen view loads", [process.execPath, "-e", tuiLoads], installedCli, env);
    yield* run("mk init my-game", [mk, "init", "my-game"], work, env);
    const project = path.join(work, "my-game");

    const started = yield* Clock.currentTimeMillis;
    const paper = yield* start("mk server", [mk, "server", "--accept-eula"], work, env);
    yield* paper.waitFor(/Done \([\d.]+s\)!/, "15 minutes");
    const took = yield* secondsSince(started);
    yield* Console.log(`[release] mk server until Paper was done: ${took}`);
    const dev = yield* start("mk dev", [mk, "dev", "."], project, env);
    const installed = yield* paper.waitFor(/Installed my-game \([0-9a-f]+\)/, "2 minutes");
    // The game's recording reaches the devtools the server runs.
    yield* paper.waitFor(/devtools: following server my-game\//, "30 seconds");
    yield* dev.handle.kill();

    yield* run("bun run check", [process.execPath, "run", "check"], project, env);
    yield* run("bun test", [process.execPath, "test"], project, env);
    const java = path.join(home, ".minekube/cache/graalvm-jdk-25.0.5");

    // Stop the server as its console would, and wait for it.
    yield* Stream.run(Stream.make(new TextEncoder().encode("stop\n")), paper.handle.stdin);
    const code = yield* paper.handle.exitCode.pipe(Effect.timeout("2 minutes"));

    const output = yield* paper.output;
    const javaInstalled = yield* fs.exists(java);
    const typesWritten = yield* fs.exists(path.join(project, "types/paper/paper.d.ts"));
    expect(installed).toMatch(/^Installed my-game/);
    expect(output).not.toContain("devtools relay:");
    expect(javaInstalled).toBe(true);
    expect(typesWritten).toBe(true);
    expect(Number(code)).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise), { timeout: 30 * 60_000 });
