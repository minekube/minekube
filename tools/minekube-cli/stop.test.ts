/**
 * A server interrupted is asked to stop before anything kills it: a stand-in that ignores SIGTERM, as a signal on
 * Windows cannot be answered at all, saves and exits only on `stop` at its console.
 */
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, FileSystem, Path, Schedule } from "effect";
import { ChildProcess } from "effect/process";
import { runUntilStopped, stopOverStdin } from "./stop.ts";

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
