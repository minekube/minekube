/**
 * `mk dev` of a project whose stack declares a network, a server and the game, as a developer runs it: the local API,
 * the relay and the process host start, the project's own `alchemy dev` plans the stack, the host runs the server, and
 * a save of the game builds it, uploads a new version and deploys it, which the running server swaps in. Stopping mk dev
 * (SIGINT, as Ctrl-C) stops Alchemy, then the host, the relay and the API, each saying when it has. Paper and Minestom.
 *
 * Run with `bun run test:e2e:alchemy` from the repo root, in a dev slot of its own (MINEKUBE_DEV_SLOT, not 0) and a
 * Minekube home of its own (MINEKUBE_HOME): a slot's API and servers belong to it. Local only: it needs Java 25 and
 * cargo, and it starts a Minecraft server.
 */
import { BunServices } from "@effect/platform-bun";
import { devSlot } from "@minekube/alchemy/DevSlot";
import { describe, expect, test } from "bun:test";
import { Effect, Exit, FileSystem, Option, Path, Schedule, Schema, Scope, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const cli = `${import.meta.dir}/../../../../apps/cli/cli.ts`;

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

/** Retries `check` every 250 ms for up to `seconds`, failing with what it waited for. */
const until = <A, E, R>(waitingFor: string, seconds: number, check: Effect.Effect<Option.Option<A>, E, R>) =>
  check.pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.fail(NotYet.make({ waitingFor })), onSome: Effect.succeed })),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4, while: Schema.is(NotYet) }),
  );

/** A project of the fixtures, `mk dev` run in it, and what its log says, until the scope closes: then it is stopped as Ctrl-C does. */
const session = Effect.fn("session")(function* (platform: "paper" | "minestom") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const slot = yield* devSlot;
  if (slot === 0) return yield* Effect.die("Run it in a dev slot of its own: MINEKUBE_DEV_SLOT=<n>, with a MINEKUBE_HOME of its own");
  const project = path.join(import.meta.dir, "projects", platform);
  const game = path.join(project, "src/game.ts");
  const original = yield* fs.readFileString(game);
  // The game as it was, whatever the test did to it.
  yield* Effect.addFinalizer(() => Effect.ignore(fs.writeFileString(game, original)));
  yield* fs.remove(path.join(project, ".alchemy"), { recursive: true, force: true });
  // Outside the scope: what mk dev said as it stopped is read after the scope closed.
  const log = yield* fs.makeTempFile({ prefix: `mk-dev-${platform}-` });
  // Started first, so it stops last: when the test is over, mk dev gets Ctrl-C and the log has what it said as it stopped.
  // Its output goes to the file by the shell, which `exec`s into it: nothing of this process has to stay alive to
  // catch what it says as it stops.
  const handle = yield* spawner.spawn(ChildProcess.make("sh", ["-c", 'exec "$0" "$@" > "$MK_DEV_LOG" 2>&1', process.execPath, cli, "dev", project, "--accept-eula"], {
    stdin: "ignore",
    env: { PORTLESS: "0", MK_DEV_LOG: log },
    extendEnv: true,
    killSignal: "SIGINT",
    forceKillAfter: "60 seconds",
  }));
  const text = fs.readFileString(log).pipe(Effect.orElseSucceed(() => ""));
  const saw = (waitingFor: string, seconds: number) =>
    until(waitingFor, seconds, Effect.map(text, (said) => (String.includes(waitingFor)(said) ? Option.some(said) : Option.none())));
  const change = (from: string, to: string) => fs.writeFileString(game, String.replace(from, to)(original));
  return { saw, change, text, exit: handle.exitCode, log };
});

describe.each(["paper", "minestom"] as const)("mk dev with a %s game", (platform) => {
  test("runs the stack's server, swaps in a save, and stops clean", () =>
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is an entry point.
    Effect.runPromise(Effect.gen(function* () {
      const scope = yield* Scope.make();
      // A test that fails still stops mk dev: the next one finds the slot free.
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const dev = yield* session(platform).pipe(Effect.provideService(Scope.Scope, scope));
      // The server the stack declares runs the game: Alchemy built it, uploaded a version and deployed it to the server.
      yield* dev.saw("fixture one: hello from the stack", 600);
      yield* dev.saw("started game ", 60);
      // A save: a new version, which the running server swaps in, the old release of its resources first.
      yield* dev.change('const version = "one"', 'const version = "two"');
      yield* dev.saw("fixture two: hello from the stack", 120);
      const swapped = yield* dev.saw("swapped in game ", 60);
      expect(swapped).toContain("fixture one: released");
      // Ctrl-C: Alchemy first, then each part mk dev started, each saying when it has.
      yield* Scope.close(scope, Exit.void);
      const stopped = yield* dev.text;
      expect(stopped).toContain("host stopped");
      expect(stopped).toContain("relay stopped");
      expect(stopped).toContain("api stopped");
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))), 900_000);
});
