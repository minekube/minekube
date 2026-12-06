import { Array, Console, Effect, FileSystem, Path, Record, Runtime, Schema, String } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { clientCommand } from "./client.ts";
import { daemonCommand } from "./daemon.ts";
import { copyTypes, platformTypes } from "@minekube/vite/Install";
import { buildCommand, defaultNetwork, defaultServer, devCommand } from "./dev.ts";
import { deployCommand, deploymentsCommand, rollbackCommand, undeployCommand, versionsCommand } from "./deploy.ts";
import { distribution, installation, sdkPackages } from "./installation.ts";
import { serverCommand } from "./server.ts";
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
const templateFiles: { readonly [P in Part | "project"]: ReadonlyArray<string> } = {
  project: ["package.json", "bun.lock", "tsconfig.json", "gitignore", "AGENTS.md", "CLAUDE.md", ".mcp.json", "recordings/README.md"],
  game: ["src/tsconfig.json", "src/Round.ts", "src/Round.test.ts", "src/game.ts", "types/paper/package.json"],
  network: ["network/tsconfig.json", "network/Lobby.ts", "network/Lobby.test.ts", "network/velocity.ts", "types/velocity/package.json"],
};

/**
 * The platform types of each part, `file:./types/<name>`: no package ships them. The project gets the types
 * its dev servers write (`mk dev` copies them), or, from a checkout, those `bun run types` generated.
 */
const partTypes: { readonly [P in Part]: { readonly name: string; readonly types: typeof platformTypes[number]["name"] } } = {
  game: { name: "@minekube/paper", types: "paper" },
  network: { name: "@minekube/velocity", types: "velocity" },
};

/** A bundle name from the project's directory: lowercase letters, digits and -, so it names a network too. */
const bundleName = (directory: string) => {
  const name = String.replace(String.replaceAll(String.toLowerCase(directory), /[^a-z0-9-]+/g, "-"), /^-+|-+$/g, "");
  return name === "" ? "game" : String.slice(name, 0, 48);
};

/**
 * The project's `vite.config.ts`: its parts' bundles, named after the project, and a target to fill in. The name
 * holds no quote, so it goes into the source as it is.
 */
const viteConfig = (directory: string, parts: ReadonlyArray<Part>) => {
  const name = bundleName(directory);
  const bundles = Array.map(parts, (part) =>
    part === "game"
      ? `        "${name}": { platform: "paper", entry: "src/game.ts" },`
      : `        "${parts.length > 1 ? `${name}-network` : name}": { platform: "velocity", entry: "network/velocity.ts" },`);
  return Array.join([
    "import { minekube } from \"@minekube/vite\";",
    "import { defineConfig } from \"vite\";",
    "",
    "export default defineConfig({",
    "  plugins: [",
    "    minekube({",
    "      // What the project builds: each bundle's platform and the module whose default export it is.",
    "      bundles: {",
    ...bundles,
    "      },",
    "      // Where `mk deploy` rolls the bundles out: a network (mk network create) and the servers a selector picks",
    "      // there, \"*\" for every one. The registry is the local one (mk registry) unless `registry` names another.",
    "      // targets: {",
    `      //   prod: { network: "${name}", selector: "*" },`,
    "      // },",
    "    }),",
    "  ],",
    "});",
    "",
  ], "\n");
};

const TemplateManifest = Schema.fromJsonString(Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }));
/** The project's package.json as it is, its keys in their order, written back as Bun writes it. */
const PackageJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), { space: 2 });

class InitFailed extends Schema.TaggedError<InitFailed, { readonly brand: unique symbol }>()("InitFailed", { step: Schema.String, exitCode: Schema.Int }) {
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
    if (existing !== undefined) {
      return yield* CliError.UserError.make({
        cause: `Destination already exists: ${destination}. Choose a new directory.`,
      });
    }

    const parent = path.dirname(destination);
    yield* fs.makeDirectory(parent, { recursive: true });
    const temporary = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".minekube-project-" });
    const staged = path.join(temporary, "project");
    const template = yield* path.fromFileUrl(new URL("./template", import.meta.url));
    for (const file of [...templateFiles.project, ...Array.flatMap(parts, (part) => templateFiles[part])]) {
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
        Effect.flatMap((exitCode) => exitCode === 0 ? Effect.void : Effect.fail(InitFailed.make({ step, exitCode }))),
      );
    const digest = yield* Digest.Digest;
    const manifestFile = path.join(staged, "package.json");
    // The template depends on every part's SDK and types; the project keeps those of its parts.
    let manifest = yield* fs.readFileString(manifestFile);
    const { dependencies } = yield* Schema.decodeEffect(TemplateManifest)(manifest);
    const unused = Array.filter(["game", "network"] as const, (part) => !parts.includes(part));
    const unusedSdks = Array.filter(sdkPackages, (sdk) => sdk.part !== undefined && unused.includes(sdk.part));
    const unusedNames = new Set([
      ...Array.map(unusedSdks, (sdk) => sdk.name),
      ...Array.map(unused, (part) => partTypes[part].name),
    ]);
    const kept = Record.filter(dependencies, (_, name) => !unusedNames.has(name));
    const packageJson = yield* Schema.decodeEffect(PackageJson)(manifest);
    manifest = `${yield* Schema.encodeEffect(PackageJson)({ ...packageJson, dependencies: kept })}\n`;
    const current = yield* installation;
    // Every SDK package, those of the other part too: `@minekube/vite` reads `@minekube/network`, which `overrides`
    // points at its tarball.
    for (const sdk of sdkPackages) {
      let specifier: string;
      if (current._tag === "Release") specifier = `${yield* distribution(current.manifest)}/${sdk.tarball}`;
      else {
        const vendor = path.join(staged, "vendor");
        yield* fs.makeDirectory(vendor, { recursive: true });
        const packed = path.join(vendor, sdk.tarball);
        yield* run(`pack ${sdk.tarball}`, ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", packed], path.join(current.root, sdk.directory));
        const bytes = yield* fs.readFile(packed);
        const digested = yield* digest.digestHex(Digest.sha256, bytes);
        const named = String.replace(sdk.tarball, /\.tgz$/, `-${String.slice(digested, 0, 12)}.tgz`);
        yield* fs.rename(packed, path.join(vendor, named));
        specifier = `file:./vendor/${named}`;
      }
      manifest = String.replaceAll(manifest, `file:./vendor/${sdk.tarball}`, specifier);
    }
    yield* fs.writeFileString(manifestFile, manifest);
    yield* fs.writeFileString(path.join(staged, "vite.config.ts"), viteConfig(path.basename(destination), parts));
    // The dev servers' types if they ran already; from a checkout, else the ones `bun run types` generated.
    const server = yield* defaultServer;
    const proxy = yield* defaultNetwork;
    const sources = {
      paper: path.join(server, platformTypes[0].plugin),
      velocity: path.join(proxy, "velocity", platformTypes[1].plugin),
    };
    let copied = yield* copyTypes(staged, sources);
    if (current._tag === "Checkout") {
      const missing = Array.filter(Array.map(parts, (part) => partTypes[part].types), (name) => !copied.includes(name));
      const generated = yield* copyTypes(staged, Record.fromEntries(Array.map(missing, (name) => [name, path.join(current.root, "packages", name)] as const)));
      copied = [...copied, ...generated];
    }
    yield* run("bun install", ["install"], staged);
    yield* fs.rename(staged, destination);
    const servers = Array.join(Array.map(parts, (part) => part === "game" ? "`mk server`" : "`mk server --network`"), " and ");
    const source = current._tag === "Checkout" ? "this checkout" : `build ${current.manifest.build}`;
    const missing = Array.filter(parts, (part) => !copied.includes(partTypes[part].types));
    yield* Console.log(`Created ${destination} (${Array.join(parts, " and ")}) with the Minekube SDK from ${source}.`);
    yield* Console.log(missing.length === 0
      ? `Run \`bun run check\` and \`bun test\` there, and \`mk dev .\` with ${servers} running to play it.`
      // The platform types come from the servers, so a project made from a release checks once one ran.
      : `Start ${servers}, then run \`mk dev .\` there: it installs the ${Array.join(parts, " and ")} and copies the ${Array.join(Array.map(missing, (part) => partTypes[part].name), " and ")} types the server${missing.length > 1 ? "s write" : " writes"} into types/. From then on \`bun run check\` and \`bun test\` work.`);
  }).pipe(Effect.scoped),
).pipe(Command.withDescription("Create a standalone Effect project in a new directory: a game, a network, or both."));

const CheckManifest = Schema.fromJsonString(Schema.Struct({
  scripts: Schema.Struct({ check: Schema.String }),
}));

class CheckFailed extends Schema.TaggedError<CheckFailed, { readonly brand: unique symbol }>()("CheckFailed", { exitCode: Schema.Int }) {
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
      Effect.mapError((cause) => CliError.UserError.make({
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
    if (exitCode !== 0) return yield* CheckFailed.make({ exitCode });
  }),
).pipe(Command.withDescription("Run the project's Bun check script."));

/**
 * Tells an expected failure by its message alone: the reason is what the user needs, not where in `mk` it
 * surfaced. The command line's own errors keep their usage text, and defects keep their stack trace.
 */
/** The `mk` command and all its subcommands: `cli.ts` runs it, `reference.ts` documents it. */
export const command = Command.make("minekube").pipe(
  Command.withDescription("Minekube project tools."),
  Command.withSubcommands([
    init, check, devCommand, buildCommand, serverCommand, daemonCommand, clientCommand, shareCommand, registryCommand, relayCommand, claimCommand, instancesCommand,
    trustCommand, loginCommand, logoutCommand, whoamiCommand, networkCommand, deployCommand, versionsCommand, deploymentsCommand, rollbackCommand, undeployCommand,
  ]),
);

