#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Data, Effect, FileSystem, Path, Runtime, Schema } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { clientCommand } from "./client.ts";
import { daemonCommand } from "./daemon.ts";
import { copyTypes, defaultNetwork, defaultServer, devCommand, platformTypes } from "./dev.ts";
import { distribution, installation, sdkPackages } from "./installation.ts";
import { serverCommand } from "./server.ts";
import { publishCommand, revisionsCommand } from "./publish.ts";
import { loginCommand, logoutCommand, whoamiCommand } from "./login.ts";
import { claimCommand, instancesCommand, networkCommand, registryCommand, trustCommand } from "./registry.ts";
import { relayCommand } from "./relay.ts";
import { shareCommand } from "./share.ts";

type Part = "game" | "network";

/** The template's files: those every project gets, and those of each part it contains. */
/**
 * The template's files: those every project gets, and those of each part it contains. `gitignore` becomes
 * `.gitignore`: packing the CLI drops files of that name.
 */
const templateFiles: Record<Part | "project", ReadonlyArray<string>> = {
  project: ["package.json", "bun.lock", "tsconfig.json", "gitignore", "AGENTS.md", "CLAUDE.md", ".mcp.json", "recordings/README.md"],
  game: ["src/tsconfig.json", "src/Round.ts", "src/Round.test.ts", "src/game.ts", "types/paper/package.json"],
  network: ["network/tsconfig.json", "network/Lobby.ts", "network/Lobby.test.ts", "network/velocity.ts", "types/velocity/package.json"],
};

/**
 * The platform types of each part, `file:./types/<name>`: no package ships them. The project gets the types
 * its dev servers write (`mk dev` copies them), or, from a checkout, those `bun run types` generated.
 */
const partTypes: Record<Part, { readonly name: string; readonly types: typeof platformTypes[number]["name"] }> = {
  game: { name: "@minekube/paper", types: "paper" },
  network: { name: "@minekube/velocity", types: "velocity" },
};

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
      Effect.catchIf(({ reason }) => reason._tag === "NotFound", () => Effect.undefined),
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
      const output = path.join(staged, file === "gitignore" ? ".gitignore" : file);
      yield* fs.makeDirectory(path.dirname(output), { recursive: true });
      yield* fs.copyFile(path.join(template, file), output);
    }
    yield* fs.copy(path.join(template, ".agents/skills/minekube-games"), path.join(staged, ".agents/skills/minekube-games"));
    // The lint configuration is the checkout's own, one file for Minekube and every project: a release packs it into
    // the template.
    const installed = yield* installation;
    yield* fs.copyFile(installed._tag === "Checkout" ? path.join(installed.root, ".oxlintrc.json") : path.join(template, ".oxlintrc.json"), path.join(staged, ".oxlintrc.json"));
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const run = (step: string, args: ReadonlyArray<string>, cwd: string) =>
      spawner.exitCode(ChildProcess.make(process.execPath, args, { cwd, stdin: "ignore", stdout: "ignore", stderr: "inherit" })).pipe(
        Effect.flatMap((exitCode) => exitCode === 0 ? Effect.void : Effect.fail(new InitFailed({ step, exitCode }))),
      );
    const digest = yield* Digest.Digest;
    const manifestFile = path.join(staged, "package.json");
    // The template depends on every part's SDK and types; the project keeps those of its parts.
    let manifest = yield* fs.readFileString(manifestFile);
    const { dependencies } = yield* Schema.decodeEffect(TemplateManifest)(manifest);
    const unused = (["game", "network"] as const).filter((part) => !parts.includes(part));
    const unusedNames = new Set([
      ...sdkPackages.filter((sdk) => sdk.part !== undefined && unused.includes(sdk.part)).map((sdk) => sdk.name),
      ...unused.map((part) => partTypes[part].name),
    ]);
    const kept = Object.fromEntries(Object.entries(dependencies).filter(([name]) => !unusedNames.has(name)));
    manifest = JSON.stringify({ ...JSON.parse(manifest), dependencies: kept }, null, 2) + "\n";
    const current = yield* installation;
    for (const sdk of sdkPackages) {
      if (unusedNames.has(sdk.name)) continue;
      let specifier: string;
      if (current._tag === "Release") specifier = `${yield* distribution(current.manifest)}/${sdk.tarball}`;
      else {
        const vendor = path.join(staged, "vendor");
        yield* fs.makeDirectory(vendor, { recursive: true });
        const packed = path.join(vendor, sdk.tarball);
        yield* run(`pack ${sdk.tarball}`, ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", packed], path.join(current.root, sdk.directory));
        const hash = (yield* digest.digestHex(Digest.sha256, yield* fs.readFile(packed))).slice(0, 12);
        const named = sdk.tarball.replace(/\.tgz$/, `-${hash}.tgz`);
        yield* fs.rename(packed, path.join(vendor, named));
        specifier = `file:./vendor/${named}`;
      }
      manifest = manifest.replaceAll(`file:./vendor/${sdk.tarball}`, specifier);
    }
    yield* fs.writeFileString(manifestFile, manifest);
    // The dev servers' types if they ran already; from a checkout, else the ones `bun run types` generated.
    const sources = {
      paper: path.join(yield* defaultServer, platformTypes[0].plugin),
      velocity: path.join(yield* defaultNetwork, "velocity", platformTypes[1].plugin),
    };
    let copied = yield* copyTypes(staged, sources);
    if (current._tag === "Checkout") {
      const missing = parts.map((part) => partTypes[part].types).filter((name) => !copied.includes(name));
      copied = [...copied, ...yield* copyTypes(staged, Object.fromEntries(missing.map((name) => [name, path.join(current.root, "packages", name)])))];
    }
    yield* run("bun install", ["install"], staged);
    yield* fs.rename(staged, destination);
    const servers = parts.map((part) => part === "game" ? "`mk server`" : "`mk server --network`").join(" and ");
    const source = current._tag === "Checkout" ? "this checkout" : `build ${current.manifest.build}`;
    const missing = parts.filter((part) => !copied.includes(partTypes[part].types));
    yield* Console.log(`Created ${destination} (${parts.join(" and ")}) with the Minekube SDK from ${source}.`);
    yield* Console.log(missing.length === 0
      ? `Run \`bun run check\` and \`bun test\` there, and \`mk dev .\` with ${servers} running to play it.`
      // The platform types come from the servers, so a project made from a release checks once one ran.
      : `Start ${servers}, then run \`mk dev .\` there: it installs the ${parts.join(" and ")} and copies the ${missing.map((part) => partTypes[part].name).join(" and ")} types the server${missing.length > 1 ? "s write" : " writes"} into types/. From then on \`bun run check\` and \`bun test\` work.`);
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

/** A failure `mk` expects, such as a refusal from the registry, already told as one line. */
class Told extends Data.TaggedError("Told")<{}> {
  readonly [Runtime.errorReported] = false;
}

/**
 * Tells an expected failure by its message alone: the reason is what the user needs, not where in `mk` it
 * surfaced. The command line's own errors keep their usage text, and defects keep their stack trace.
 */
const tell = (error: unknown): Effect.Effect<never, Told | CliError.CliError> =>
  CliError.isCliError(error)
    ? Effect.fail(error)
    : Console.error(error instanceof Error ? error.message : String(error)).pipe(Effect.andThen(Effect.fail(new Told())));

const command = Command.make("minekube").pipe(
  Command.withDescription("Minekube project tools."),
  Command.withSubcommands([init, check, devCommand, serverCommand, daemonCommand, clientCommand, shareCommand, registryCommand, relayCommand, claimCommand, instancesCommand, trustCommand, loginCommand, logoutCommand, whoamiCommand, networkCommand, publishCommand, revisionsCommand]),
);

installation.pipe(
  Effect.flatMap((current) =>
    Command.run(command, { version: current._tag === "Release" ? `${current.manifest.version} (build ${current.manifest.build})` : "0.1.0 (checkout)" })
  ),
  Effect.catch(tell),
  Effect.provide([Digest.layerWebCrypto, FetchHttpClient.layer]),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
