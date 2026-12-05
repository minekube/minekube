#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Data, Effect, FileSystem, Path, Runtime, Schema } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { clientCommand } from "./client.ts";
import { daemonCommand } from "./daemon.ts";
import { devCommand } from "./dev.ts";
import { serverCommand } from "./server.ts";
import { claimCommand, instancesCommand, registryCommand } from "./registry.ts";
import { relayCommand } from "./relay.ts";
import { shareCommand } from "./share.ts";

type Part = "game" | "network";

/** The template's files: those every project gets, and those of each part it contains. */
const templateFiles: Record<Part | "project", ReadonlyArray<string>> = {
  project: ["package.json", "bun.lock", "tsconfig.json", ".gitignore", ".oxlintrc.json", "AGENTS.md", "CLAUDE.md", ".mcp.json", "recordings/README.md"],
  game: ["src/tsconfig.json", "src/Round.ts", "src/Round.test.ts", "src/game.ts"],
  network: ["network/tsconfig.json", "network/Lobby.ts", "network/Lobby.test.ts", "network/velocity.ts"],
};

/**
 * The SDK packages a new project gets, packed from this checkout as `bun publish` would ship them, with
 * the part that needs them. The template names each `file:./vendor/<tarball>`; the project gets it named
 * by its content hash, so Bun resolves new SDK contents instead of reusing a cached tarball the lockfile
 * pins by integrity.
 */
const sdkPackages: ReadonlyArray<{ readonly name: string; readonly directory: string; readonly tarball: string; readonly part?: Part }> = [
  { name: "@minekube/runtime", directory: "../../packages/runtime", tarball: "minekube-runtime.tgz" },
  { name: "@minekube/games", directory: "../../packages/games", tarball: "minekube-games.tgz", part: "game" },
  { name: "@minekube/paper", directory: "../../packages/paper", tarball: "minekube-paper.tgz", part: "game" },
  { name: "@minekube/network", directory: "../../packages/network", tarball: "minekube-network.tgz", part: "network" },
  { name: "@minekube/velocity", directory: "../../packages/velocity", tarball: "minekube-velocity.tgz", part: "network" },
];

const TemplateManifest = Schema.fromJsonString(Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }));

class InitFailed extends Data.TaggedError("InitFailed")<{ readonly step: string; readonly exitCode: number }> {
  override get message() {
    return `${this.step} exited with code ${this.exitCode}`;
  }
}

const init = Command.make("init", {
  directory: Argument.String("directory"),
  game: Flag.Boolean("game").pipe(Flag.withDefault(false), Flag.withDescription("A game for the Paper server, in src/. The default when neither part is named.")),
  network: Flag.Boolean("network").pipe(Flag.withDefault(false), Flag.withDescription("A network bundle for the Velocity proxy, in network/: a lobby with /lobby and kick fallback.")),
}, ({ directory, game, network }) =>
  Effect.gen(function* () {
    const parts: ReadonlyArray<Part> = [...(game || !network ? ["game" as const] : []), ...(network ? ["network" as const] : [])];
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
    const temporary = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".minekube-project-" });
    const staged = path.join(temporary, "project");
    const template = yield* path.fromFileUrl(new URL("./template", import.meta.url));
    for (const file of [...templateFiles.project, ...parts.flatMap((part) => templateFiles[part])]) {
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
    // The template depends on every part's SDK; the project keeps those of its parts.
    let manifest = yield* fs.readFileString(manifestFile);
    const { dependencies } = yield* Schema.decodeUnknownEffect(TemplateManifest)(manifest);
    const unused = sdkPackages.filter((sdk) => sdk.part !== undefined && !parts.includes(sdk.part));
    const kept = Object.fromEntries(Object.entries(dependencies).filter(([name]) => !unused.some((sdk) => sdk.name === name)));
    manifest = JSON.stringify({ ...JSON.parse(manifest), dependencies: kept }, null, 2) + "\n";
    for (const sdk of sdkPackages) {
      if (unused.includes(sdk)) continue;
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
    const servers = parts.map((part) => part === "game" ? "`mk server`" : "`mk server --network`").join(" and ");
    yield* Console.log(`Created ${destination} (${parts.join(" and ")}) with the Minekube SDK from this checkout. Run \`bun run check\` and \`bun test\` there, and \`mk dev .\` with ${servers} running to play it.`);
  }).pipe(Effect.scoped),
).pipe(Command.withDescription("Create a standalone Effect project in a new directory: a game, a network, or both."));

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
  Command.withSubcommands([init, check, devCommand, serverCommand, daemonCommand, clientCommand, shareCommand, registryCommand, relayCommand, claimCommand, instancesCommand]),
);

Command.run(command, { version: "0.1.0" }).pipe(
  Effect.provide([Digest.layerWebCrypto, FetchHttpClient.layer]),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
