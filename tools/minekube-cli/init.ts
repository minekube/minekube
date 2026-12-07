/**
 * `mk init`: a new project from the template, in a new or empty folder.
 */
import { Array, Console, Effect, FileSystem, Option, Path, Record, Schema, String } from "effect";
import { Argument, CliError, Command, Flag, Prompt } from "effect/cli";
import { Digest } from "effect/crypto";
import type { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PlatformVersion } from "@minekube/network/Registry";
import { type PlatformRelease, versioned, type Versioned } from "@minekube/vite/Config";
import { copyTypes } from "@minekube/vite/Install";
import { distribution, installation, sdkPackages } from "./installation.ts";
import { hostedPaper, newestStable, type PlatformUnavailable } from "./platforms.ts";
import { generateAll } from "./types.ts";
import { known, resolveApi } from "./apis.ts";
import { Output, styles } from "./output.ts";
import { develop } from "./dev.ts";
import { askForProject, folderAt, places, rememberProject } from "./scaffold.ts";
import { afterInit, printNext } from "./next.ts";
import { followSlot } from "./slot.ts";
import { done, step } from "./steps.ts";

export type Part = "game" | "proxy";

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
const viteConfig = (directory: string, parts: ReadonlyArray<Part>, versions: Partial<Record<Versioned, string>>, api: Option.Option<string>, network: Option.Option<string>) => {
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
    ...Option.match(network, {
      onNone: () => ["      // targets: {", `      //   prod: { network: "${name}", selector: "*" },`, "      // },"],
      onSome: (target) => ["      targets: {", `        prod: { network: "${target}", selector: "*" },`, "      },"],
    }),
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

/** A new project: its folder, which must be new or empty, its parts, platform versions, API and network. */
export interface NewProject {
  readonly destination: string;
  readonly parts: ReadonlyArray<Part>;
  readonly paper: Option.Option<string>;
  readonly velocity: Option.Option<string>;
  /** What `api` in vite.config.ts says, if anything (`apiToWrite`). */
  readonly api: Option.Option<string>;
  /** The network its target `prod` deploys to; without one the target is a comment to fill in. */
  readonly network: Option.Option<string>;
}

/** Creates the project, as `mk init` does, and remembers it for `mk` to offer it again. */
export const createProject = Effect.fn("createProject")(function* (project: NewProject) {
  const { parts, paper, velocity, api: projectApi, network } = project;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destination = path.resolve(project.destination);
  const folder = yield* folderAt(destination);
  const inPlace = yield* fs.exists(destination);
  if (folder._tag !== "Empty") {
    return yield* CliError.UserError.make({
      cause: folder._tag === "Unsuitable"
        ? `${destination} is ${folder.what}. Choose a new folder for the project.`
        : `${destination} is not empty. Choose a new or empty folder.`,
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
      viteConfig(path.basename(destination), parts, Record.fromEntries(Array.map(named, ([platform, { version }]) => [platform, version] as const)), projectApi, network),
    );
    // The types of exactly those versions, generated once per build into the Minekube home.
    const generated = yield* generateAll(named);
    yield* copyTypes(staged, generated);
    yield* run("bun install", ["install"], staged).pipe(step({ title: "Install dependencies" }));
    if (inPlace) {
      // Into the folder the person is in, entry by entry: renaming over it would leave their shell in a deleted folder.
      for (const entry of yield* fs.readDirectory(staged)) yield* fs.rename(path.join(staged, entry), path.join(destination, entry));
    } else yield* fs.rename(staged, destination);
    yield* rememberProject(destination);
    const source = current._tag === "Checkout" ? "this checkout" : `build ${current.manifest.build}`;
    yield* done({ title: `Created ${path.basename(destination)}`, detail: `${Array.join(parts, " and ")}, Minekube SDK from ${source}` });
    return destination;
}, Effect.scoped);

/** The folder of the project `mk init` creates: the one named, else the current one when it is empty, else one a person names. */
const destinationOf = Effect.fn("destinationOf")(function* (directory: Option.Option<string>) {
  if (Option.isSome(directory)) return directory.value;
  const where = yield* places;
  const here = yield* folderAt(where.cwd);
  if (here._tag === "Empty") return where.cwd;
  const output = yield* Output;
  if (!output.interactive) {
    return yield* CliError.UserError.make({
      cause: here._tag === "Unsuitable" ? `This is ${here.what}. Name the project's folder: mk init <name>` : "This folder is not empty. Name the project's folder: mk init <name>",
    });
  }
  const { directory: chosen } = yield* askForProject({ inside: false });
  return chosen;
});

export const initCommand = Command.make("init", {
  directory: Argument.String("directory").pipe(
    Argument.optional,
    Argument.withDescription("The project's folder, new or empty. Defaults to the current folder when it is empty; else mk asks for a name and a folder."),
  ),
  game: Flag.Boolean("game").pipe(Flag.withDefault(false), Flag.withDescription("A game for the Paper server, in src/. The default when neither part is named.")),
  proxy: Flag.Boolean("proxy").pipe(Flag.withDefault(false), Flag.withDescription("A proxy bundle for Velocity, in proxy/: a lobby with /lobby and kick fallback.")),
  paper: Flag.String("paper").pipe(Flag.optional, Flag.withMetavar("version"), Flag.withDescription("The Paper version the game is built for, such as 1.21.8. Defaults to the newest with a stable build that a host runs, since the game's fixed instance runs it.")),
  velocity: Flag.String("velocity").pipe(Flag.optional, Flag.withMetavar("version"), Flag.withDescription("The Velocity version the proxy bundle is built for, such as 4.3.1. Defaults to the newest with a stable build.")),
  network: Flag.String("network").pipe(Flag.optional, Flag.withMetavar("name"), Flag.withDescription("The network mk deploy deploys to, as the target prod. Without it, vite.config.ts has the target as a comment.")),
  api: Flag.String("api").pipe(Flag.optional, Flag.withMetavar("api"), Flag.withDescription(
    "The Minekube API the project deploys to: local, a name this build knows such as staging, or a URL. vite.config.ts names it only when it is not the API this build was made for.",
  )),
}, ({ directory, game, proxy, paper, velocity, network, api }) =>
  Effect.gen(function* () {
    const parts: ReadonlyArray<Part> = [...(game || !proxy ? ["game" as const] : []), ...(proxy ? ["proxy" as const] : [])];
    const projectApi = yield* Option.match(api, { onNone: () => Effect.succeed(Option.none<string>()), onSome: apiToWrite });
    const destination = yield* createProject({ destination: yield* destinationOf(directory), parts, paper, velocity, api: projectApi, network });
    const where = yield* places;
    const next = afterInit({ directory: destination, cwd: where.cwd, home: where.home });
    const output = yield* Output;
    if (!output.interactive) return yield* printNext(next);
    // A person at a terminal plays it from here, without another command.
    const play = yield* Prompt.Confirm({ message: `Play it now? ${styles(output.color).dim(next[0]?.command ?? "mk dev")}`, initial: true });
    if (!play) return yield* printNext(next);
    yield* Console.log(styles(output.color).dim(`→ ${next[0]?.command ?? "mk dev"}`));
    yield* develop(destination, { server: Option.none(), minestom: Option.none(), proxy: Option.none(), replaceInstances: false, eula: false, slot: Option.none() });
  }),
).pipe(
  Command.withShortDescription("Create a project: a game, a proxy bundle or both"),
  Command.withDescription(
    "Create a standalone Effect project in a new or empty folder: a game for the Paper server in src/, a proxy bundle for Velocity in proxy/, or both.\n\n" +
      "The project gets the Minekube SDK, a vite.config.ts that names its bundles and the newest stable platform versions (or those --paper and --velocity name), " +
      "the platform types of those versions, an AGENTS.md and the Minekube Games skill; then mk runs bun install there. Generating the types needs Java, and PaperMC or a build in the cache.",
  ),
  Command.withExamples([
    { command: "mk init", description: "In an empty folder: a game there" },
    { command: "mk init my-game", description: "A game for the Paper server" },
    { command: "mk init my-lobby --proxy", description: "A proxy bundle for Velocity" },
    { command: "mk init my-network --game --proxy", description: "Both, as one project" },
  ]),
);

