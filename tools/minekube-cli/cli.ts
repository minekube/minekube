#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Data, Effect, FileSystem, Path, Runtime, Schema } from "effect";
import { Argument, CliError, Command } from "effect/cli";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { clientCommand } from "./client.ts";
import { daemonCommand } from "./daemon.ts";
import { devCommand } from "./dev.ts";
import { serverCommand } from "./server.ts";
import { shareCommand } from "./share.ts";

const templateFiles = [
  "package.json",
  "bun.lock",
  "tsconfig.json",
  ".gitignore",
  ".oxlintrc.json",
  "AGENTS.md",
  "CLAUDE.md",
  ".mcp.json",
  "src/Round.ts",
  "src/Round.test.ts",
  "src/game.ts",
  "recordings/README.md",
];

/**
 * The SDK packages a new project gets, packed from this checkout as `bun publish` would ship them. The
 * template names each `file:./vendor/<tarball>`; the project gets it named by its content hash, so Bun
 * resolves new SDK contents instead of reusing a cached tarball the lockfile pins by integrity.
 */
const sdkPackages = [
  { directory: "../../packages/games", tarball: "minekube-games.tgz" },
  { directory: "../../packages/runtime", tarball: "minekube-runtime.tgz" },
  { directory: "../../packages/paper", tarball: "minekube-paper.tgz" },
];

class InitFailed extends Data.TaggedError("InitFailed")<{ readonly step: string; readonly exitCode: number }> {
  override get message() {
    return `${this.step} exited with code ${this.exitCode}`;
  }
}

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
    yield* fs.copy(path.join(template, ".agents/skills/minekube-games"), path.join(staged, ".agents/skills/minekube-games"));
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const run = (step: string, args: ReadonlyArray<string>, cwd: string) =>
      spawner.exitCode(ChildProcess.make(process.execPath, args, { cwd, stdin: "ignore", stdout: "ignore", stderr: "inherit" })).pipe(
        Effect.flatMap((exitCode) => exitCode === 0 ? Effect.void : Effect.fail(new InitFailed({ step, exitCode }))),
      );
    const vendor = path.join(staged, "vendor");
    yield* fs.makeDirectory(vendor, { recursive: true });
    const digest = yield* Digest.Digest;
    const manifestFile = path.join(staged, "package.json");
    let manifest = yield* fs.readFileString(manifestFile);
    for (const sdk of sdkPackages) {
      const source = yield* path.fromFileUrl(new URL(sdk.directory, import.meta.url));
      const packed = path.join(vendor, sdk.tarball);
      yield* run(`pack ${sdk.tarball}`, ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", packed], source);
      const hash = (yield* digest.digestHex(Digest.sha256, yield* fs.readFile(packed))).slice(0, 12);
      const named = sdk.tarball.replace(/\.tgz$/, `-${hash}.tgz`);
      yield* fs.rename(packed, path.join(vendor, named));
      manifest = manifest.replaceAll(`file:./vendor/${sdk.tarball}`, `file:./vendor/${named}`);
    }
    yield* fs.writeFileString(manifestFile, manifest);
    yield* run("bun install", ["install"], staged);
    yield* fs.rename(staged, destination);
    yield* Console.log(`Created ${destination} with the Minekube SDK from this checkout. Run \`bun run check\` and \`bun test\` there, and \`mk dev .\` to play it.`);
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
  Command.withSubcommands([init, check, devCommand, serverCommand, daemonCommand, clientCommand, shareCommand]),
);

Command.run(command, { version: "0.1.0" }).pipe(
  Effect.provide([Digest.layerWebCrypto, FetchHttpClient.layer]),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
