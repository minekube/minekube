/**
 * A project's platform types for exactly the version it names (docs/projects.md, "Plattform-Versionen"), without a
 * running server: the build's jars from PaperMC (Minestom's from Maven Central), and the generator the runtimes write their own server's types with
 * (`PlatformTypes` in `apps/runtime-core`, in `minekube-typegen.jar`), run by the Java `mk` manages. Generated once
 * per build into the Minekube home (`types/<platform>/<version>-<build>`), shared by every project, and copied from
 * there into the project's `types/<platform>`.
 */
import { describeRelease, mavenOf, platformNames, type PlatformRelease, type PluginApi, releases, type Versioned } from "@minekube/vite/Config";
import { type GeneratedTypes, syncTypes, typesFolder } from "@minekube/vite/Install";
import { Array, Console, Effect, FileSystem, Option, Order, Path, Schema, Stream, String } from "effect";
import { Argument, Command } from "effect/cli";
import { Digest } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { exitCodeLogged, home, javaExecutable, renameSettled, runtimeJar } from "./installation.ts";
import { pluginJar } from "./maven.ts";
import { minestomJars } from "./minestom.ts";
import { download, jarName, resolve } from "./platforms.ts";
import * as Project from "./project.ts";
import { step } from "./steps.ts";

export class TypesFailed extends Schema.TaggedError<TypesFailed, { readonly brand: unique symbol }>()("TypesFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** The jars under `directory`, by their path in it, in a fixed order. */
const jarsIn = Effect.fn("jarsIn")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(directory))) return [];
  const files = yield* fs.readDirectory(directory, { recursive: true });
  return Array.map(Array.sort(Array.filter(files, String.endsWith(".jar")), Order.String), (file) => path.join(directory, file));
});

/**
 * Everything a Paper build loads, as its server does: Paper's own launcher (Paperclip, with `paperclip.patchonly`)
 * downloads Mojang's server, checks it and every library against the hashes it carries, and patches the server. It
 * runs in a folder of its own and becomes `directory` only when it finished, so `directory` is always complete.
 * The patched server first, as its classes come before the libraries' (Paper patches Brigadier).
 */
export const paperJars = Effect.fn("paperJars")(function* (java: string, jar: string, directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(directory))) {
    yield* fs.makeDirectory(path.dirname(directory), { recursive: true });
    const partial = yield* fs.makeTempDirectory({ directory: path.dirname(directory), prefix: `.${path.basename(directory)}-` });
    const code = yield* exitCodeLogged(ChildProcess.make(java, ["-Dpaperclip.patchonly=true", "-jar", jar], { cwd: partial, stdin: "ignore", stdout: "ignore" })).pipe(
      Effect.onExit((exit) => (exit._tag === "Success" && exit.value === 0 ? Effect.void : fs.remove(partial, { recursive: true, force: true }).pipe(Effect.ignore))),
    );
    if (code !== 0) return yield* TypesFailed.make({ reason: `Paperclip could not set up ${path.basename(jar)} (exit code ${code})` });
    // Another run that finished first set up the same build: keep its folder.
    yield* renameSettled(partial, directory).pipe(
      Effect.catch((error) =>
        Effect.flatMap(fs.exists(directory), (there) => (there ? fs.remove(partial, { recursive: true, force: true }) : Effect.fail(error)))),
    );
  }
  return [...(yield* jarsIn(path.join(directory, "versions"))), ...(yield* jarsIn(path.join(directory, "libraries")))];
});

/**
 * Where the types of a build are kept for every project: `types/<platform>/<version>-<build>` in the Minekube home
 * (`types/minestom/<version>`: a Minestom release has no builds), and with plugin APIs `<version>-<build>-<hash>`, the
 * hash of their coordinates.
 */
const typesDirectory = Effect.fn("typesDirectory")(function* (root: string, platform: Versioned, release: PlatformRelease, plugins: ReadonlyArray<PluginApi>) {
  const digest = yield* Digest.Digest;
  const build = `${root}/types/${platform}/${release.build === undefined ? release.version : `${release.version}-${release.build}`}`;
  if (plugins.length === 0) return build;
  const coordinates = Array.join(Array.sort(Array.map(plugins, mavenOf), Order.String), "\n");
  const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(coordinates));
  return `${build}-${String.slice(hash, 0, 12)}`;
});

/**
 * Every jar the build of `release` loads, downloaded into the Minekube home's cache where needed, and the release with
 * the build it resolved to: Minestom's from Maven Central, Paper's and Velocity's from PaperMC.
 */
export const platformJars = Effect.fn("platformJars")(function* (java: string, root: string, platform: Versioned, release: PlatformRelease) {
  const path = yield* Path.Path;
  if (platform === "minestom") {
    const jars = yield* minestomJars(release.version, path.join(root, "cache"));
    return { jars, built: { version: release.version } satisfies PlatformRelease };
  }
  const cache = path.join(root, "cache", platform);
  const pinned = yield* resolve(platform, release, [cache]);
  const downloaded = yield* download(pinned, cache);
  const jar = path.join(cache, downloaded);
  const jars = platform === "paper" ? yield* paperJars(java, jar, path.join(cache, String.replace(jarName(pinned), /\.jar$/, ""))) : [jar];
  return { jars, built: { version: pinned.version, build: Number(pinned.build) } satisfies PlatformRelease };
});

/** What generating runs on: the Java `mk` manages, and the generator's jar. */
interface Generator {
  readonly java: string;
  readonly typegen: string;
}

const generator = Effect.gen(function* () {
  const java = yield* javaExecutable(Option.none());
  const typegen = yield* runtimeJar("typegen");
  return { java, typegen } satisfies Generator;
});

/**
 * The types of `release` of `platform`, generated unless the Minekube home has them for this build and generator
 * already. Downloads the build's jar once into the cache, next to everything it loads.
 */
const generateWith = Effect.fn("generate")(function* ({ java, typegen }: Generator, platform: Versioned, release: PlatformRelease) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* home;
  const plugins = release.plugins ?? [];
  const { jars, built } = yield* platformJars(java, root, platform, release);
  const resolved = { ...built, ...(plugins.length === 0 ? {} : { plugins }) };
  const pluginJars = yield* Effect.forEach(plugins, (plugin) => pluginJar(plugin, path.join(root, "cache", "maven")), { concurrency: 1 });
  const directory = yield* typesDirectory(root, platform, resolved, plugins);
  const args = ["-cp", typegen, "com.minekube.typegen.PlatformTypes", platform, directory, ...jars, ...Array.flatMap(pluginJars, (plugin) => ["--plugin", plugin])];
  yield* Effect.scoped(Effect.gen(function* () {
    const handle = yield* spawner.spawn(ChildProcess.make(java, args, { stdin: "ignore" }));
    // What it says on stderr as its own lines, through `Console`: inside `mk dev`, not over its screen.
    yield* Effect.forkScoped(Stream.runForEach(Stream.splitLines(Stream.decodeText(handle.stderr)), (line) => Console.error(line)).pipe(Effect.ignore));
    const printed = yield* Stream.mkString(Stream.decodeText(handle.stdout));
    const code = yield* handle.exitCode;
    if (code !== 0) return yield* TypesFailed.make({ reason: `Generating the ${platformNames[platform]} types failed (exit code ${code})` });
    return printed;
  })).pipe(
    Effect.mapError((error) => (Schema.is(TypesFailed)(error) ? error : TypesFailed.make({ reason: `Generating the ${platformNames[platform]} types: ${error.message}` }))),
  );
  return { platform, release: resolved, directory } satisfies GeneratedTypes;
});

/** The types of every platform `named` names, generated where needed. */
export const generateAll = Effect.fn("generateAll")(function* (named: ReadonlyArray<readonly [Versioned, PlatformRelease]>) {
  if (named.length === 0) return [];
  const using = yield* generator;
  return yield* Effect.forEach(named, ([platform, release]) =>
    generateWith(using, platform, release).pipe(step({ title: `Types for ${platformNames[platform]} ${describeRelease(release)}` })), { concurrency: 1 });
});

/**
 * The project in `directory` with the types of the platform versions its `vite.config.ts` names, in its
 * `types/<platform>` (where it has one: the examples in a Minekube checkout take the workspace's), reinstalled where
 * they changed. What `mk types` does, and `mk dev` first.
 */
export const projectTypes = Effect.fn("projectTypes")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(directory);
  const config = yield* Project.config(root);
  const typed = yield* Effect.filter(releases(config), ([platform]) => fs.exists(path.join(typesFolder(root, platform), "package.json")));
  const generated = yield* generateAll(typed);
  const updated = yield* syncTypes(root, generated);
  for (const types of generated) {
    if (updated.includes(types.platform)) yield* Console.log(`types/${types.platform} has the types of ${platformNames[types.platform]} ${describeRelease(types.release)} now`);
  }
  return generated;
});

export const typesCommand = Command.make("types", {
  root: Argument.String("root").pipe(Argument.withDefault("."), Argument.withDescription("The project: the directory with its vite.config.ts, as for vite.")),
}, ({ root }) =>
  Effect.gen(function* () {
    const generated = yield* projectTypes(root);
    if (generated.length === 0) return yield* Console.log("The project has no Paper, Minestom or Velocity bundle with a types/<platform> folder: no platform types to generate");
    yield* Console.log(`The project is typed for ${Array.join(Array.map(generated, ({ platform, release }) => `${platformNames[platform]} ${describeRelease(release)}`), " and ")}`);
  })
).pipe(
  Command.withShortDescription("Generate the platform types the project names"),
  Command.withDescription(
    "Generate the project's platform types into types/, without a server: for the versions its vite.config.ts names (paper.version, minestom.version, velocity.version), " +
      "with the APIs of the other plugins it names (plugins).\n\n" +
      "They come from that build's jars, downloaded once from PaperMC (Minestom's from Maven Central), through the generator the runtimes use, " +
      "and stay in the Minekube home for every project. mk dev runs this first.",
  ),
);
