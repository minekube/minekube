import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const openApi = {
  openapi: "3.1.0",
  info: { title: "Test game contract", version: "1.0.0" },
  paths: {},
  components: {
    schemas: {
      Action: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 2 },
          target: { $ref: "#/components/schemas/TargetStatus" },
        },
        required: ["name", "target"],
      },
      GameEvent: { type: "string", enum: ["game.started", "game.ended"] },
      TargetStatus: {
        type: "object",
        properties: { online: { type: "boolean" } },
      },
      ActionResult: { type: "boolean" },
    },
  },
};

test("contract generation writes Bun-formatted TypeScript and leaves it untouched on rerun", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped();
      const cli = yield* path.fromFileUrl(
        new URL("./cli.ts", import.meta.url),
      );
      const input = "openapi.json";
      const output = "generated-contract.ts";
      const outputPath = path.join(directory, output);
      yield* fs.writeFileString(
        path.join(directory, input),
        JSON.stringify(openApi),
      );

      const options = { cwd: directory, stderr: "inherit" } as const;
      const generate = spawner.exitCode(
        ChildProcess.make(
          process.execPath,
          [cli, "contract", input, "--schemas-out", output],
          options,
        ),
      );
      const checkFormat = spawner.exitCode(
        ChildProcess.make(
          process.execPath,
          ["fmt", "--no-script", "--check", output],
          options,
        ),
      );
      const success = ChildProcessSpawner.ExitCode(0);
      expect(yield* generate).toBe(success);
      const source = yield* fs.readFileString(outputPath);
      expect(source).toContain("export const Action =");
      expect(yield* checkFormat).toBe(success);

      const marker = new Date("2000-01-01T00:00:00Z");
      yield* fs.utimes(outputPath, marker, marker);
      const before = yield* fs.stat(outputPath);
      expect(yield* generate).toBe(success);
      expect((yield* fs.stat(outputPath)).mtime).toEqual(before.mtime);
      expect(yield* fs.readFileString(outputPath)).toBe(source);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));
