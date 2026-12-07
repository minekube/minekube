/**
 * A server interrupted is asked to stop before anything kills it: a stand-in that ignores SIGTERM, as a signal on
 * Windows cannot be answered at all, saves and exits only on `stop` at its console.
 */
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Clock, Effect, Fiber, FileSystem, Path, Schedule } from "effect";
import { ChildProcess } from "effect/process";
import { loggedReady, readiness, runUntilStopped, stopOverStdin } from "./stop.ts";

const server = `
process.on("SIGTERM", () => {});
const out = process.argv[1];
await Bun.write(out + ".started", "");
for await (const line of console) {
  if (line.trim() === "stop") {
    await Bun.write(out, "saved");
    process.exit(0);
  }
}
`;

describe("runUntilStopped", () => {
  test("sends stop and waits for the exit before the kill", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-stop-" });
      const out = path.join(directory, "world");
      const command = ChildProcess.make(process.execPath, ["-e", server, out], { stdin: "pipe", stdout: "ignore", stderr: "inherit" });
      const running = yield* Effect.forkChild(runUntilStopped({ command, stop: stopOverStdin, within: "10 seconds" }));
      yield* fs.exists(`${out}.started`).pipe(
        Effect.flatMap((started) => (started ? Effect.void : Effect.fail("starting" as const))),
        Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
      );
      yield* Fiber.interrupt(running);
      const saved = yield* fs.readFileString(out);
      expect(saved).toBe("saved");
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise), 20_000);
});

const encoded = (text: string) => new TextEncoder().encode(text);

/** Expects what `effect` answers to be `expected`. */
const answers = <E, R>(effect: Effect.Effect<boolean, E, R>, expected: boolean) => Effect.map(effect, (actual) => {
  expect(actual).toBe(expected);
});

describe("readiness", () => {
  test("sees each platform's ready line, also split across chunks, and only a whole line", () =>
    Effect.gen(function* () {
      const paper = yield* readiness("paper");
      yield* paper.see(encoded("[12:00:01 INFO]: Preparing level \"world\"\n[12:00:04 INFO]: Do"));
      yield* answers(paper.ready, false);
      yield* paper.see(encoded("ne (3.2s)! For help, type \"help\""));
      // Not yet: the line has not ended.
      yield* answers(paper.ready, false);
      yield* paper.see(encoded("\n"));
      yield* answers(paper.ready, true);
      const minestom = yield* readiness("minestom");
      yield* minestom.see(encoded("Done (1s) is not Minestom's\n"));
      yield* answers(minestom.ready, false);
      yield* minestom.see(encoded("INFO: Minestom 2026.12.07a (Minecraft 26.3) listens on 127.0.0.1:40123, offline mode\n"));
      yield* answers(minestom.ready, true);
    }).pipe(Effect.runPromise));

  test("a log says ready only once it is the run's own: the one before does not count", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-ready-" });
      const log = path.join(directory, "latest.log");
      yield* answers(loggedReady({ log, since: 0, platform: "paper" }), false);
      yield* fs.writeFileString(log, "[INFO]: Done (3.2s)! For help, type \"help\"\n");
      const now = yield* Clock.currentTimeMillis;
      yield* answers(loggedReady({ log, since: now + 60_000, platform: "paper" }), false);
      yield* answers(loggedReady({ log, since: now - 60_000, platform: "paper" }), true);
      yield* fs.writeFileString(log, "[INFO]: Preparing level \"world\"\n");
      yield* answers(loggedReady({ log, since: now - 60_000, platform: "paper" }), false);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise));
});

describe("runUntilStopped of a server not ready", () => {
  test("kills it after 5 s rather than waiting for a stop it never answers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-starting-" });
      const started = path.join(directory, "started");
      // As Paper while it loads its worlds: deaf to SIGTERM and to its console.
      const command = ChildProcess.make("sh", ["-c", `trap '' TERM; touch "${started}"; while :; do sleep 0.05; done`], { stdin: "pipe", stdout: "ignore", stderr: "inherit" });
      const running = yield* Effect.forkChild(runUntilStopped({ command, stop: stopOverStdin, within: "60 seconds", ready: () => Effect.succeed(false) }));
      yield* fs.exists(started).pipe(
        Effect.flatMap((there) => (there ? Effect.void : Effect.fail("starting" as const))),
        Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
      );
      const since = yield* Clock.currentTimeMillis;
      yield* Fiber.interrupt(running);
      const took = (yield* Clock.currentTimeMillis) - since;
      // On Windows a kill is TerminateProcess, with no signal to ignore: the server is gone at once, nothing waited for.
      expect(took).toBeGreaterThanOrEqual(process.platform === "win32" ? 0 : 4_500);
      expect(took).toBeLessThan(process.platform === "win32" ? 4_500 : 15_000);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise), 30_000);
});
