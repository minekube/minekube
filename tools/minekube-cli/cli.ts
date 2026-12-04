#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Data, Effect, FileSystem, Path, Runtime, Schema } from "effect";
import { Argument, CliError, Command } from "effect/cli";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { devCommand } from "./dev.ts";
import { serverCommand } from "./server.ts";

const templateFiles = [
  "package.json",
  "bun.lock",
  "tsconfig.json",
  ".gitignore",
  ".oxlintrc.json",
  "AGENTS.md",
  "CLAUDE.md",
  "src/game.ts",
];

const init = Command.make("init", { directory: Argument.String("directory") }, ({ directory }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const destination = path.resolve(directory);
    const existing = yield* fs.lstat(destination).pipe(
      Effect.catchIf(({ reason }) => reason._tag === "NotFound", () => Effect.succeed(undefined)),
    );
    if (existing) {
      return yield* new CliError.UserError({
        cause: `Destination already exists: ${destination}. Choose a new directory.`,
      });
    }

    const parent = path.dirname(destination);
    yield* fs.makeDirectory(parent, { recursive: true });
    const temporary = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".minekube-games-" });
    const staged = path.join(temporary, "game");
    const template = yield* path.fromFileUrl(new URL("./template", import.meta.url));
    for (const file of templateFiles) {
      const output = path.join(staged, file);
      yield* fs.makeDirectory(path.dirname(output), { recursive: true });
      yield* fs.copyFile(path.join(template, file), output);
    }
    // The same skill agents use in the Minekube repo, with its references.
    const skill = yield* path.fromFileUrl(new URL("../../.agents/skills/minekube-games", import.meta.url));
    yield* fs.copy(skill, path.join(staged, ".agents/skills/minekube-games"));
    yield* fs.rename(staged, destination);
    yield* Console.log(`Created ${destination}. Run \`bun install --frozen-lockfile\` and \`bun run check\` there.`);
  }).pipe(Effect.scoped),
).pipe(Command.withDescription("Create a standalone Effect game project in a new directory."));

const CheckManifest = Schema.fromJsonString(Schema.Struct({
  scripts: Schema.Struct({ check: Schema.String }),
}));

class CheckFailed extends Data.TaggedError("CheckFailed")<{ readonly exitCode: number }> {
  readonly [Runtime.errorReported] = false;

  get [Runtime.errorExitCode]() {
    return this.exitCode;
  }
}

const check = Command.make("check", {
  directory: Argument.String("directory").pipe(Argument.withDefault(".")),
}, ({ directory }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const cwd = path.resolve(directory);
    yield* fs.readFileString(path.join(cwd, "package.json")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CheckManifest)),
      Effect.mapError((cause) => new CliError.UserError({
        cause,
        userMessage: `Expected a package.json with a check script in ${cwd}.`,
      })),
    );
    const exitCode = yield* spawner.exitCode(ChildProcess.make(process.execPath, ["run", "check"], {
      cwd,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }));
    if (exitCode !== 0) return yield* new CheckFailed({ exitCode });
  }),
).pipe(Command.withDescription("Run the project's Bun check script."));

const command = Command.make("minekube").pipe(
  Command.withDescription("Minekube project tools."),
  Command.withSubcommands([init, check, devCommand, serverCommand]),
);

Command.run(command, { version: "0.1.0" }).pipe(
  Effect.provide([Digest.layerWebCrypto, FetchHttpClient.layer]),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
