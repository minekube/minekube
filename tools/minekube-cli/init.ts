/**
 * `mk init`: a new project from the template, in a new or empty folder.
 */
import { Array, Console, Effect, FileSystem, Option, Path, Record, Schema, Stream, String } from "effect";
import { Argument, CliError, Command, Flag, Prompt } from "effect/cli";
import { Digest } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { PlatformRelease, Versioned } from "@minekube/vite/Config";
import { copyTypes } from "@minekube/vite/Install";
import { distribution, installation, renameSettled, sdkPackages } from "./installation.ts";
import { allParts, bundleName, installDependencies, PackageJson, type Part, partPackages, partPlatform, partVersion, writePart } from "./parts.ts";
import { generateAll } from "./types.ts";
import { commandApi, known, resolveApi } from "./apis.ts";
import { accountApi, loggedIn } from "./account.ts";
import { createNetwork } from "./deploy.ts";
import { deployDocs, firstTarget, networkNameOf } from "./deploy-setup.ts";
import { refused } from "./minekube-api.ts";
import { Output, styles } from "./output.ts";
import { develop } from "./dev.ts";
import { askForProject, folderAt, places, rememberProject } from "./scaffold.ts";
import { afterInit, printNext } from "./next.ts";
import { followSlot } from "./slot.ts";
import { done } from "./steps.ts";

/**
 * The template's files every project gets, whatever its parts. `gitignore` becomes `.gitignore`: packing the CLI drops
 * files of that name.
 */
const projectFiles: ReadonlyArray<string> = ["package.json", "bun.lock", "tsconfig.json", "gitignore", "AGENTS.md", "CLAUDE.md", ".mcp.json", "recordings/README.md"];

/**
 * The `vite.config.ts` of a project without parts yet, named `name`: no bundles, a target to fill in. Each part adds
 * its bundle, version and instance (`writePart`). The name holds no quote, so it goes into the source as it is.
 */
const baseConfig = (name: string, api: Option.Option<string>, network: Option.Option<string>) =>
  Array.join([
    "import { minekube } from \"@minekube/vite\";",
    "import { defineConfig } from \"vite\";",
    "",
    "export default defineConfig({",
    "  plugins: [",
    "    minekube({",
    "      // What the project builds: each bundle's platform and the module whose default export it is.",
    "      bundles: {",
    "      },",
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

/**
 * Where the project in `directory` gets each SDK package, by its tarball's name: the Minekube distribution of this
 * build, or for a checkout, packed into the project's `vendor/`, named by its content.
 */
const sdkSources = Effect.fn("sdkSources")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const current = yield* installation;
  const sources: Record<string, string> = {};
  for (const sdk of sdkPackages) {
    if (current._tag === "Release") {
      sources[sdk.tarball] = `${yield* distribution(current.manifest)}/${sdk.tarball}`;
      continue;
    }
    const vendor = path.join(directory, "vendor");
    yield* fs.makeDirectory(vendor, { recursive: true });
    const packed = path.join(vendor, sdk.tarball);
    const exitCode = yield* spawner.exitCode(ChildProcess.make(process.execPath, ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", packed], {
      cwd: path.join(current.root, sdk.directory), stdin: "ignore", stdout: "ignore", stderr: "inherit",
    }));
    if (exitCode !== 0) return yield* InitFailed.make({ step: `pack ${sdk.tarball}`, exitCode });
    const bytes = yield* fs.readFile(packed);
    const digested = yield* digest.digestHex(Digest.sha256, bytes);
    const named = String.replace(sdk.tarball, /\.tgz$/, `-${String.slice(digested, 0, 12)}.tgz`);
    yield* fs.rename(packed, path.join(vendor, named));
    sources[sdk.tarball] = `file:./vendor/${named}`;
  }
  return sources;
});

/**
 * The files of a project in `directory`, as `mk init` writes them: the template's own, the Minekube Games skill for
 * every agent, the lint configuration, package.json with the SDK from `sdk` (by tarball), and vite.config.ts; then
 * each of `parts` at its platform version, as `mk add` adds one.
 */
export const writeProject = Effect.fn("writeProject")(function* (project: {
  readonly directory: string;
  readonly name: string;
  readonly api: Option.Option<string>;
  readonly network: Option.Option<string>;
  readonly sdk: Readonly<Record<string, string>>;
  readonly parts: ReadonlyArray<readonly [Part, string]>;
}) {
  const { directory } = project;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const template = yield* path.fromFileUrl(new URL("./template", import.meta.url));
  for (const file of projectFiles) {
    const output = path.join(directory, file === "gitignore" ? ".gitignore" : file);
    yield* fs.makeDirectory(path.dirname(output), { recursive: true });
    yield* fs.copyFile(path.join(template, file), output);
  }
  yield* fs.copy(path.join(template, ".agents/skills/minekube-games"), path.join(directory, ".agents/skills/minekube-games"));
  // Claude Code reads skills from .claude/skills, other agents from .agents/skills: one skill, linked. Where a link
  // cannot be made (Windows without the right to make one), a copy, which mk init writes again only on a new project.
  const claudeSkill = path.join(directory, ".claude/skills/minekube-games");
  yield* fs.makeDirectory(path.dirname(claudeSkill), { recursive: true });
  yield* fs.symlink("../../.agents/skills/minekube-games", claudeSkill).pipe(
    Effect.catch(() => fs.copy(path.join(template, ".agents/skills/minekube-games"), claudeSkill)),
  );
  // The agent's devtools are those of the dev slot mk init runs in; mk dev moves them with the slot.
  yield* followSlot(directory);
  // The lint configuration is the checkout's own, one file for Minekube and every project: a release packs it into
  // the template.
  const installed = yield* installation;
  yield* fs.copyFile(installed._tag === "Checkout" ? path.join(installed.root, ".oxlintrc.json") : path.join(template, ".oxlintrc.json"), path.join(directory, ".oxlintrc.json"));
  // The template depends on every part's SDK and types; the project starts without them, and each part adds its own.
  // Every SDK package is there all the same: `@minekube/vite` reads `@minekube/network`, which `overrides` points at.
  const manifestFile = path.join(directory, "package.json");
  const text = yield* fs.readFileString(manifestFile);
  const { dependencies } = yield* Schema.decodeEffect(TemplateManifest)(text);
  const partsOnly = Array.flatMap(allParts, partPackages);
  const packageJson = yield* Schema.decodeEffect(PackageJson)(text);
  const kept = `${yield* Schema.encodeEffect(PackageJson)({ ...packageJson, dependencies: Record.filter(dependencies, (_, name) => !partsOnly.includes(name)) })}\n`;
  const manifest = Array.reduce(Record.toEntries(project.sdk), kept, (written, [tarball, specifier]) => String.replaceAll(written, `file:./vendor/${tarball}`, specifier));
  yield* fs.writeFileString(manifestFile, manifest);
  yield* fs.writeFileString(path.join(directory, "vite.config.ts"), baseConfig(project.name, project.api, project.network));
  for (const [part, version] of project.parts) yield* writePart({ directory, name: project.name, part, version });
});

/** Git's variables that point it at another repository than the folder's own. */
const gitPointers: ReadonlyArray<string> = ["GIT_DIR", "GIT_WORK_TREE"];

/**
 * Makes `directory` a git repository, with `git init`, only when git says it is in none; it never fails. A folder
 * in a repository, one git does not trust (dubious ownership), or no git (the command `git` names) leave it as it is.
 * Git runs in `environment`, this process's by default, without GIT_DIR and GIT_WORK_TREE, which would point it at
 * another repository, and in English (LC_ALL=C), so its answer can be read. Whether it made one.
 */
export const initGitRepository = Effect.fn("initGitRepository")(function* ({ directory, git = "git", environment = process.env }: {
  readonly directory: string;
  readonly git?: string;
  readonly environment?: { readonly [name: string]: string | undefined };
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = {
    ...Record.filter(environment, (value, name) => value !== undefined && !Array.contains(gitPointers, name)),
    LC_ALL: "C",
  };
  const ran = (args: ReadonlyArray<string>) =>
    Effect.scoped(Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(git, args, { cwd: directory, env, extendEnv: false, stdin: "ignore", stdout: "ignore" }));
      const said = yield* Stream.mkString(Stream.decodeText(handle.stderr));
      const code = yield* handle.exitCode;
      return { code, said };
    })).pipe(Effect.option);
  const asked = yield* ran(["rev-parse", "--is-inside-work-tree"]);
  if (Option.isNone(asked) || asked.value.code === 0 || !String.includes("not a git repository")(asked.value.said)) return false;
  const made = yield* ran(["init", "--quiet"]);
  return Option.exists(made, ({ code }) => code === 0);
});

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
    // Each platform's version named explicitly, the newest stable one unless given, so an update is a deliberate edit.
    const given: { readonly [P in Part]: Option.Option<string> } = { game: paper, proxy: velocity };
    const versions = yield* Effect.forEach(parts, (part) => Effect.map(partVersion(part, given[part]), (version) => [part, version] as const), { concurrency: 1 });
    const sdk = yield* sdkSources(staged);
    yield* writeProject({ directory: staged, name: bundleName(path.basename(destination)), api: projectApi, network, sdk, parts: versions });
    const named = Array.map(versions, ([part, version]): readonly [Versioned, PlatformRelease] => [partPlatform[part], { version }]);
    // The types of exactly those versions, generated once per build into the Minekube home.
    const generated = yield* generateAll(named);
    yield* copyTypes(staged, generated);
    yield* installDependencies(staged);
    if (inPlace) {
      // Into the folder the person is in, entry by entry: renaming over it would leave their shell in a deleted folder.
      for (const entry of yield* fs.readDirectory(staged)) yield* renameSettled(path.join(staged, entry), path.join(destination, entry));
    } else yield* renameSettled(staged, destination);
    const repository = yield* initGitRepository({ directory: destination });
    yield* rememberProject(destination);
    const current = yield* installation;
    const source = current._tag === "Checkout" ? "this checkout" : `build ${current.manifest.build}`;
    yield* done({ title: `Created ${path.basename(destination)}`, detail: `${Array.join(parts, " and ")}, Minekube SDK from ${source}${repository ? ", a git repository" : ""}` });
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

/**
 * At a terminal, for an account logged in at the project's API: offers the network named after the project, created
 * now or the account's own already, for the target `prod`. None where the person says no, or it cannot be created,
 * saying why: the target is then a comment to fill in.
 */
const offerNetwork = Effect.fn("offerNetwork")(function* (destination: string, projectApi: Option.Option<string>) {
  const path = yield* Path.Path;
  const output = yield* Output;
  const api = yield* commandApi(Option.none(), { project: projectApi, fallback: "build" });
  if (!output.interactive || !(yield* loggedIn(api))) return Option.none<string>();
  const network = networkNameOf(path.basename(destination));
  const owned = yield* Effect.flatMap(accountApi(api), (client) => refused(client.account.networks())).pipe(Effect.orElseSucceed(() => []));
  const yours = Array.contains(owned, network);
  const dim = styles(output.color).dim;
  const deploy = yield* Prompt.Confirm({
    message: `${yours ? `Deploy it to your network ${network}` : `Create the network ${network} to deploy it to`}? ${dim(`the target ${firstTarget.name} in vite.config.ts`)}`,
    initial: true,
  });
  if (!deploy) {
    yield* Console.log(dim(`Later: name a network in targets of vite.config.ts, as ${deployDocs} shows`));
    return Option.none<string>();
  }
  if (yours) return Option.some(network);
  const created = yield* Effect.result(createNetwork(api, network));
  if (created._tag === "Failure") {
    yield* Console.error(`Not created: ${created.failure.message}. Name a network in targets of vite.config.ts later, as ${deployDocs} shows`);
    return Option.none<string>();
  }
  yield* Console.log(`Created your network ${network}.`);
  // The API's words, as mk network create prints them: free hosting, or why there is none.
  if (Option.isSome(created.success.hosting)) yield* Console.log(created.success.hosting.value);
  return Option.some(network);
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
  network: Flag.String("network").pipe(Flag.optional, Flag.withMetavar("name"), Flag.withDescription("The network mk deploy deploys to, as the target prod. Without it, mk offers at a terminal, where you are logged in, to create one named after the project; else vite.config.ts has the target as a comment.")),
  api: Flag.String("api").pipe(Flag.optional, Flag.withMetavar("api"), Flag.withDescription(
    "The Minekube API the project deploys to: local, a name this build knows such as staging, or a URL. vite.config.ts names it only when it is not the API this build was made for.",
  )),
}, ({ directory, game, proxy, paper, velocity, network, api }) =>
  Effect.gen(function* () {
    const parts: ReadonlyArray<Part> = [...(game || !proxy ? ["game" as const] : []), ...(proxy ? ["proxy" as const] : [])];
    const projectApi = yield* Option.match(api, { onNone: () => Effect.succeed(Option.none<string>()), onSome: apiToWrite });
    const folder = yield* destinationOf(directory);
    const target = Option.isSome(network) ? network : yield* offerNetwork(folder, projectApi);
    const destination = yield* createProject({ destination: folder, parts, paper, velocity, api: projectApi, network: target });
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
      "the platform types of those versions, an AGENTS.md and the Minekube Games skill; then mk runs bun install there, and git init unless the folder is in a git repository already or git is missing. Generating the types needs Java, and PaperMC or a build in the cache.",
  ),
  Command.withExamples([
    { command: "mk init", description: "In an empty folder: a game there" },
    { command: "mk init my-game", description: "A game for the Paper server" },
    { command: "mk init my-lobby --proxy", description: "A proxy bundle for Velocity" },
    { command: "mk init my-network --game --proxy", description: "Both, as one project" },
  ]),
);

