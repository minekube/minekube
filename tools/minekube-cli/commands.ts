import { Array, Console, Effect, FileSystem, Option, Path, Record, Runtime, Schema, String } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";
import type { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { clientCommand } from "./client.ts";
import { daemonCommand } from "./daemon.ts";
import { PlatformVersion } from "@minekube/network/Registry";
import { describeRelease, platformNames, type PlatformRelease, versioned, type Versioned } from "@minekube/vite/Config";
import { copyTypes } from "@minekube/vite/Install";
import { buildCommand, devCommand } from "./dev.ts";
import { deployCommand, deploymentsCommand, rollbackCommand, undeployCommand, versionsCommand } from "./deploy.ts";
import { distribution, installation, sdkPackages } from "./installation.ts";
import { hostedPaper, newestStable, type PlatformUnavailable } from "./platforms.ts";
import { serverCommand } from "./server.ts";
import { followSlot } from "./slot.ts";
import { loginCommand, logoutCommand, whoamiCommand } from "./login.ts";
import { claimCommand, networkCommand, apiCommand, trustCommand } from "./minekube-api.ts";
import { hostsCommand, instancesCommand } from "./instances.ts";
import { relayCommand } from "./relay.ts";
import { shareCommand } from "./share.ts";
import { generateAll, typesCommand } from "./types.ts";
import { OutputSetting } from "./help.ts";
import { known, resolveApi } from "./apis.ts";
import { completions } from "./completions.ts";

type Part = "game" | "proxy";

/** The template's files: those every project gets, and those of each part it contains. */
/**
 * The template's files: those every project gets, and those of each part it contains. `gitignore` becomes
 * `.gitignore`: packing the CLI drops files of that name.
 */
const templateFiles: { readonly [P in Part | "project"]: ReadonlyArray<string> } = {
  project: ["package.json", "bun.lock", "tsconfig.json", "gitignore", "AGENTS.md", "CLAUDE.md", ".mcp.json", "recordings/README.md"],
  game: ["src/tsconfig.json", "src/Round.ts", "src/Round.test.ts", "src/game.ts", "src/sleep.ts", "types/paper/package.json"],
  proxy: ["proxy/tsconfig.json", "proxy/Lobby.ts", "proxy/Lobby.test.ts", "proxy/velocity.ts", "types/velocity/package.json"],
};

/**
 * The platform of each part and its types, `file:./types/<platform>`: no package ships them. `mk` generates them for
 * the version the project names (`mk types`).
 */
const partTypes: { readonly [P in Part]: { readonly name: string; readonly platform: "paper" | "velocity" } } = {
  game: { name: "@minekube/paper-types", platform: "paper" },
  proxy: { name: "@minekube/velocity-types", platform: "velocity" },
};

/** The versions a host runs, where the project's version is also that of its fixed instance. */
const hosted: { readonly [P in "paper" | "velocity"]: ReadonlyArray<string> | undefined } = { paper: hostedPaper, velocity: undefined };

/** A bundle name from the project's directory: lowercase letters, digits and -, so it names a network too. */
const bundleName = (directory: string) => {
  const name = String.replace(String.replaceAll(String.toLowerCase(directory), /[^a-z0-9-]+/g, "-"), /^-+|-+$/g, "");
  return name === "" ? "game" : String.slice(name, 0, 48);
};

/** A game's server in its network: it sleeps while empty (`src/sleep.ts`) and wakes for the next player. */
const fixedInstance = [
  "      // Servers the network's host runs, so the game needs none of your own: mk deploy and mk dev ensure them,",
  "      // stopped. A player's login wakes one, and src/sleep.ts stops it again once no player has been on it for 10 minutes.",
  "      instances: {",
  "        main: {",
  "          platform: \"paper\",",
  "          labels: { \"minekube.com/entry\": \"true\" },",
  "          resources: { memoryMiB: 2048 },",
  "          volumes: { \"/data\": { name: \"main\", sizeMiB: 5120 } },",
  "        },",
  "      },",
];

/**
 * The project's `vite.config.ts`: its parts' bundles, named after the project, a game's server that sleeps while
 * empty, and a target to fill in. The name holds no quote, so it goes into the source as it is.
 */
const viteConfig = (directory: string, parts: ReadonlyArray<Part>, versions: Partial<Record<Versioned, string>>, api: Option.Option<string>) => {
  const name = bundleName(directory);
  const pinned = Array.flatMap(versioned, (platform) => {
    const version = versions[platform];
    return version === undefined ? [] : [`      ${platform}: { version: "${version}" },`];
  });
  const bundles = Array.map(parts, (part) =>
    part === "game"
      ? `        "${name}": { platform: "paper", entry: "src/game.ts" },`
      : `        "${parts.length > 1 ? `${name}-proxy` : name}": { platform: "velocity", entry: "proxy/velocity.ts" },`);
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
    "      // The platform versions the bundles are built for: types/ has their API (mk types), the dev server runs them,",
    "      // and mk deploy warns about servers that run another. Change one on purpose, then let bun run check show what broke.",
    ...pinned,
    ...(parts.includes("game") ? fixedInstance : []),
    ...Option.match(api, {
      onNone: () => [],
      onSome: (url) => ["      // The Minekube API mk deploy and dev.join go to, instead of the one mk was built for.", `      api: "${url}",`],
    }),
    "      // Where `mk deploy` rolls the bundles out: a network (mk network create) and the servers a selector picks",
    "      // there, \"*\" for every one.",
    "      // targets: {",
    `      //   prod: { network: "${name}", selector: "*" },`,
    "      // },",
    "    }),",
    "  ],",
    "});",
    "",
  ], "\n");
};

/**
 * What `api` in a new project's vite.config.ts says for `--api`: nothing for the API this build was made for, `local`
 * for the local one, else the URL, never a name only `mk` knows, as Vite reads it too.
 */
const apiToWrite = Effect.fn("apiToWrite")(function* (text: string) {
  const { default: build } = yield* known;
  const url = yield* resolveApi(text).pipe(Effect.mapError((error) => CliError.UserError.make({ cause: error.message })));
  if (Option.contains(build, url) || (Option.isNone(build) && String.trim(text) === "local")) return Option.none<string>();
  return Option.some(String.trim(text) === "local" ? "local" : url);
});

const TemplateManifest = Schema.fromJsonString(Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }));
/** The project's package.json as it is, its keys in their order, written back as Bun writes it. */
const PackageJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), { space: 2 });

class InitFailed extends Schema.TaggedError<InitFailed, { readonly brand: unique symbol }>()("InitFailed", { step: Schema.String, exitCode: Schema.Int }) {
  override get message() {
    return `${this.step} exited with code ${this.exitCode}`;
  }
}

const init = Command.make("init", {
  directory: Argument.String("directory").pipe(Argument.withDescription("The new project's directory; it must not exist yet.")),
  game: Flag.Boolean("game").pipe(Flag.withDefault(false), Flag.withDescription("A game for the Paper server, in src/. The default when neither part is named.")),
  proxy: Flag.Boolean("proxy").pipe(Flag.withDefault(false), Flag.withDescription("A proxy bundle for Velocity, in proxy/: a lobby with /lobby and kick fallback.")),
  paper: Flag.String("paper").pipe(Flag.optional, Flag.withMetavar("version"), Flag.withDescription("The Paper version the game is built for, such as 1.21.8. Defaults to the newest with a stable build that a host runs, since the game's fixed instance runs it.")),
  api: Flag.String("api").pipe(Flag.optional, Flag.withMetavar("api"), Flag.withDescription(
    "The Minekube API the project deploys to: local, a name this build knows such as staging, or a URL. vite.config.ts names it only when it is not the API this build was made for.",
  )),
  velocity: Flag.String("velocity").pipe(Flag.optional, Flag.withMetavar("version"), Flag.withDescription("The Velocity version the proxy bundle is built for, such as 4.3.1. Defaults to the newest with a stable build.")),
}, ({ directory, game, proxy, paper, velocity, api }) =>
  Effect.gen(function* () {
    const parts: ReadonlyArray<Part> = [...(game || !proxy ? ["game" as const] : []), ...(proxy ? ["proxy" as const] : [])];
    const projectApi = yield* Option.match(api, { onNone: () => Effect.succeed(Option.none<string>()), onSome: apiToWrite });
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
    // Claude Code reads skills from .claude/skills, other agents from .agents/skills: one skill, linked. Where a link
    // cannot be made (Windows without the right to make one), a copy, which mk init writes again only on a new project.
    const claudeSkill = path.join(staged, ".claude/skills/minekube-games");
    yield* fs.makeDirectory(path.dirname(claudeSkill), { recursive: true });
    yield* fs.symlink("../../.agents/skills/minekube-games", claudeSkill).pipe(
      Effect.catch(() => fs.copy(path.join(template, ".agents/skills/minekube-games"), claudeSkill)),
    );
    // The agent's devtools are those of the dev slot mk init runs in; mk dev moves them with the slot.
    yield* followSlot(staged);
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
    const unused = Array.filter(["game", "proxy"] as const, (part) => !parts.includes(part));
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
    // Each platform's version named explicitly, the newest stable one unless given, so an update is a deliberate edit.
    const given: Record<"paper" | "velocity", Option.Option<string>> = { paper, velocity };
    const named = yield* Effect.forEach(parts, (part) => {
      const { platform } = partTypes[part];
      const version = given[platform];
      // The game's fixed instance runs the project's Paper version, so it is one a host runs; a proxy bundle runs on
      // no managed instance.
      const among = hosted[platform];
      const checked: Effect.Effect<string, PlatformUnavailable | CliError.UserError, HttpClient.HttpClient> = Option.match(version, {
        onNone: () => newestStable(platform, among),
        onSome: (text) => Schema.decodeEffect(PlatformVersion)(text).pipe(
          Effect.mapError(() => CliError.UserError.make({ cause: `${text} is no ${platform} version: write it as PaperMC does, such as ${platform === "paper" ? "1.21.8" : "4.3.1"}` })),
          Effect.tap((chosen) =>
            among === undefined || among.includes(chosen)
              ? Effect.void
              : Console.error(`Warning: a host runs no Paper ${chosen}, so it refuses the fixed instance main (Unsupported). Hosts run ${Array.join(among, ", ")}.`)
          ),
        ),
      });
      return Effect.map(checked, (checkedVersion): readonly [Versioned, PlatformRelease] => [platform, { version: checkedVersion }]);
    }, { concurrency: 1 });
    yield* fs.writeFileString(
      path.join(staged, "vite.config.ts"),
      viteConfig(path.basename(destination), parts, Record.fromEntries(Array.map(named, ([platform, { version }]) => [platform, version] as const)), projectApi),
    );
    // The types of exactly those versions, generated once per build into the Minekube home.
    const generated = yield* generateAll(named);
    yield* copyTypes(staged, generated);
    yield* run("bun install", ["install"], staged);
    yield* fs.rename(staged, destination);
    const servers = Array.join(Array.map(parts, (part) => part === "game" ? "`mk server`" : "`mk server --network`"), " and ");
    const source = current._tag === "Checkout" ? "this checkout" : `build ${current.manifest.build}`;
    const typed = Array.join(Array.map(generated, ({ platform, release }) => `${platformNames[platform]} ${describeRelease(release)}`), " and ");
    yield* Console.log(`Created ${destination} (${Array.join(parts, " and ")}) with the Minekube SDK from ${source}, typed for ${typed}.`);
    yield* Console.log(`Run \`bun run check\` and \`bun test\` there, and \`mk dev .\` with ${servers} started there to play it.`);
  }).pipe(Effect.scoped),
).pipe(
  Command.withShortDescription("Create a project: a game, a proxy bundle or both"),
  Command.withDescription(
    "Create a standalone Effect project in a new directory: a game for the Paper server in src/, a proxy bundle for Velocity in proxy/, or both.\n\n" +
      "The project gets the Minekube SDK, a vite.config.ts that names its bundles and the newest stable platform versions (or those --paper and --velocity name), " +
      "the platform types of those versions, an AGENTS.md and the Minekube Games skill; then mk runs bun install there. Generating the types needs Java, and PaperMC or a build in the cache.",
  ),
  Command.withExamples([
    { command: "mk init my-game", description: "A game for the Paper server" },
    { command: "mk init my-lobby --proxy", description: "A proxy bundle for Velocity" },
    { command: "mk init my-network --game --proxy", description: "Both, as one project" },
  ]),
);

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
).pipe(
  Command.withShortDescription("Type-check and lint the project"),
  Command.withDescription("Run the project's check script (bun run check): the type check and lint every project from mk init has. Exits with its exit code."),
);

/** The `mk` command and all its subcommands, by task: `cli.ts` runs it, `reference.ts` documents it. */
export const command = Command.make("mk").pipe(
  Command.withDescription("Develop, test and ship Minecraft games and networks with Minekube."),
  Command.withGlobalFlags([OutputSetting]),
  Command.withSubcommands([
    { group: "Develop", commands: [init, devCommand, buildCommand, check, typesCommand] },
    { group: "Ship", commands: [deployCommand, versionsCommand, deploymentsCommand, rollbackCommand, undeployCommand] },
    { group: "Networks", commands: [networkCommand, instancesCommand, hostsCommand, trustCommand, claimCommand] },
    { group: "Account", commands: [loginCommand, logoutCommand, whoamiCommand] },
    { group: "Local services", commands: [serverCommand, clientCommand, daemonCommand, apiCommand, relayCommand, shareCommand] },
    { group: "Shell", commands: [completions] },
  ]),
  Command.withExamples([
    { command: "mk init my-game", description: "Create a game project" },
    { command: "mk server --accept-eula", description: "In the project folder: start the dev server" },
    { command: "mk dev", description: "In a second terminal: build and hot-swap on save" },
  ]),
);
