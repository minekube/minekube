/**
 * A server stopped the way Paper wants it: asked to stop, so it saves its worlds, given time to exit, and only then
 * killed. Interrupting a child process kills it with a signal, and on Windows a signal is no request at all but
 * TerminateProcess, so the request comes another way: the `stop` console command, over RCON or the server's stdin.
 */
import { Array, Clock, Duration, Effect, FileSystem, Option, Stream, String } from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { rcon, type RconTarget } from "./rcon.ts";

/** Asks a running server to stop. */
export type StopRequest<E, R> = (handle: ChildProcessSpawner.ChildProcessHandle) => Effect.Effect<unknown, E, R>;

/** The platforms whose servers say when they are ready. */
export type ReadyPlatform = "paper" | "minestom" | "velocity";

/**
 * The line a server logs once it is ready, by platform: Paper's and Velocity's `Done (`, after the worlds are loaded,
 * and the Minestom runtime's `listens on <host>:<port>`.
 */
export const readyLines: Readonly<Record<ReadyPlatform, RegExp>> = {
  paper: /\bDone \(/u,
  velocity: /\bDone \(/u,
  minestom: /\blistens on \S+:\d+/u,
};

/**
 * How long a server that has not said it is ready gets to exit before it is killed. It has no world worth saving yet,
 * and Paper stopped while it loads its worlds never exits by itself: it waits for its I/O pool to drain.
 */
export const startingGrace = Duration.seconds(5);

/**
 * Follows a server's output, chunk by chunk, for its ready line: a line split across chunks counts too. `see` takes
 * each chunk, `ready` tells whether the line came.
 */
export const readiness = (platform: ReadyPlatform) =>
  Effect.sync(() => {
    const decoder = new TextDecoder();
    let rest = "";
    let ready = false;
    return {
      see: (chunk: Uint8Array) =>
        Effect.sync(() => {
          if (ready) return;
          const lines = String.split(rest + decoder.decode(chunk, { stream: true }), "\n");
          rest = Option.getOrElse(Array.last(lines), () => "");
          ready = Array.some(Array.dropRight(lines, 1), (line) => readyLines[platform].test(line));
        }),
      ready: Effect.sync(() => ready),
    };
  });

/**
 * Whether the server whose log is `log` said it is ready since `since` (epoch milliseconds): a log older than that is
 * the one of the run before, which the server replaces as it starts.
 */
export const loggedReady = ({ log, since, platform }: { readonly log: string; readonly since: number; readonly platform: ReadyPlatform }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(log);
    const modified = Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() });
    if (modified < since) return false;
    const text = yield* fs.readFileString(log);
    return readyLines[platform].test(text);
  }).pipe(Effect.orElseSucceed(() => false));

/**
 * Kills a server that has not said it is ready: SIGTERM, then SIGKILL after `startingGrace`, its process group with it.
 * It never fails.
 */
export const killedStarting = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  Effect.gen(function* () {
    const running = yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false));
    if (running) yield* handle.kill({ forceKillAfter: startingGrace }).pipe(Effect.ignore);
  });

/**
 * Runs `command` until it exits, and when interrupted first sends `stop` and waits up to `within` for the exit,
 * before the spawner kills what is still there. `started` gets the process once it runs, to note its pid. With
 * `ready`, a server that has not said it is ready is killed after `startingGrace` instead: there is nothing to save.
 */
export const runUntilStopped = <E, R, E2 = never, R2 = never, R3 = never>({ command, stop, within, started, ready }: {
  readonly command: ChildProcess.Command;
  readonly stop: StopRequest<E, R>;
  readonly within: Duration.Input;
  readonly started?: (handle: ChildProcessSpawner.ChildProcessHandle) => Effect.Effect<void, E2, R2>;
  readonly ready?: (since: number) => Effect.Effect<boolean, never, R3>;
}) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const since = yield* Clock.currentTimeMillis;
    const handle = yield* spawner.spawn(command);
    if (started !== undefined) yield* started(handle);
    // Finalizers run last added first: this one before the spawner's kill.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const isReady = ready === undefined ? true : yield* ready(since);
        return yield* (isReady ? stopped({ handle, stop, within }) : killedStarting(handle));
      })
    );
    return yield* handle.exitCode;
  }));

/**
 * Sends `stop` to a server still running and waits up to `within` for it to exit; it never fails. A request that
 * fails or gets no answer within `within` (a server still starting has no RCON yet, a stuck one never answers) is
 * left to the kill at once, but on Windows: there the console's Ctrl-C reached the server too and it is stopping on
 * its own, and the kill would end that.
 */
export const stopped = <E, R>({ handle, stop, within }: { readonly handle: ChildProcessSpawner.ChildProcessHandle; readonly stop: StopRequest<E, R>; readonly within: Duration.Input }) =>
  Effect.gen(function* () {
    const running = yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false));
    if (!running) return;
    const asked = yield* stop(handle).pipe(Effect.timeout(within), Effect.as(true), Effect.orElseSucceed(() => false));
    if (asked || process.platform === "win32") yield* handle.exitCode.pipe(Effect.timeout(within), Effect.ignore);
  });

/** `stop` over the server's RCON, which `target` reads (from `server.properties`, once the server set it up). */
export const stopOverRcon = <E, R>(target: Effect.Effect<RconTarget, E, R>): StopRequest<unknown, R> => () => Effect.flatMap(target, (to) => rcon(to, "stop"));

/** `stop` on the server's console, its stdin, which must be a pipe. */
export const stopOverStdin: StopRequest<unknown, never> = (handle) => Stream.run(Stream.make(new TextEncoder().encode("stop\n")), handle.stdin);
