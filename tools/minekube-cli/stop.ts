/**
 * A server stopped the way Paper wants it: asked to stop, so it saves its worlds, given time to exit, and only then
 * killed. Interrupting a child process kills it with a signal, and on Windows a signal is no request at all but
 * TerminateProcess, so the request comes another way: the `stop` console command, over RCON or the server's stdin.
 */
import { type Duration, Effect, Stream } from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { rcon, type RconTarget } from "./rcon.ts";

/** Asks a running server to stop. */
export type StopRequest<E, R> = (handle: ChildProcessSpawner.ChildProcessHandle) => Effect.Effect<unknown, E, R>;

/**
 * Runs `command` until it exits, and when interrupted first sends `stop` and waits up to `within` for the exit,
 * before the spawner kills what is still there. `started` gets the process once it runs, to note its pid.
 */
export const runUntilStopped = <E, R, E2 = never, R2 = never>({ command, stop, within, started }: {
  readonly command: ChildProcess.Command;
  readonly stop: StopRequest<E, R>;
  readonly within: Duration.Input;
  readonly started?: (handle: ChildProcessSpawner.ChildProcessHandle) => Effect.Effect<void, E2, R2>;
}) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(command);
    if (started !== undefined) yield* started(handle);
    // Finalizers run last added first: this one before the spawner's kill.
    yield* Effect.addFinalizer(() => stopped({ handle, stop, within }));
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
