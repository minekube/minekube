/**
 * A project's platform types for exactly the version it names (docs/projects.md, "Plattform-Versionen"), without a
 * running server: the build's jars from PaperMC, and the generator the runtimes write their own server's types with
 * (`PlatformTypes` in `apps/runtime-core`, in `minekube-typegen.jar`), run by the Java `mk` manages. Generated once
 * per build into the Minekube home (`types/<platform>/<version>-<build>`), shared by every project, and copied from
 * there into the project's `types/<platform>`.
 */
import { describeRelease, platformNames, type PlatformRelease, releases, type Versioned } from "@minekube/vite/Config";
import { type GeneratedTypes, syncTypes, typesFolder } from "@minekube/vite/Install";
import { Array, Console, Effect, FileSystem, Option, Order, Path, Schema, String } from "effect";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { home, javaExecutable, runtimeJar } from "./installation.ts";
import { download, jarName, type Pinned, resolve } from "./platforms.ts";
import * as Project from "./project.ts";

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
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if (!(yield* fs.exists(directory))) {
    yield* fs.makeDirectory(path.dirname(directory), { recursive: true });
    const partial = yield* fs.makeTempDirectory({ directory: path.dirname(directory), prefix: `.${path.basename(directory)}-` });
    const code = yield* spawner.exitCode(ChildProcess.make(java, ["-Dpaperclip.patchonly=true", "-jar", jar], { cwd: partial, stdin: "ignore", stdout: "ignore", stderr: "inherit" })).pipe(
      Effect.onExit((exit) => (exit._tag === "Success" && exit.value === 0 ? Effect.void : fs.remove(partial, { recursive: true, force: true }).pipe(Effect.ignore))),
    );
    if (code !== 0) return yield* TypesFailed.make({ reason: `Paperclip could not set up ${path.basename(jar)} (exit code ${code})` });
    // Another run that finished first set up the same build: keep its folder.
    yield* fs.rename(partial, directory).pipe(
      Effect.catch((error) =>
        Effect.flatMap(fs.exists(directory), (there) => (there ? fs.remove(partial, { recursive: true, force: true }) : Effect.fail(error)))),
    );
  }
  return [...(yield* jarsIn(path.join(directory, "versions"))), ...(yield* jarsIn(path.join(directory, "libraries")))];
});

/** Where the types of a build are kept for every project: `types/<platform>/<version>-<build>` in the Minekube home. */
const typesDirectory = (root: string, pinned: Pinned) => `${root}/types/${pinned.project}/${pinned.version}-${pinned.build}`;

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
  const cache = path.join(root, "cache", platform);
  const pinned = yield* resolve(platform, release, [cache]);
  const downloaded = yield* download(pinned, cache);
  const jar = path.join(cache, downloaded);
  const loads = platform === "paper" ? paperJars(java, jar, path.join(cache, String.replace(jarName(pinned), /\.jar$/, ""))) : Effect.succeed([jar]);
  const jars = yield* loads;
  const directory = typesDirectory(root, pinned);
  const output = yield* spawner.string(ChildProcess.make(java, ["-cp", typegen, "com.minekube.typegen.PlatformTypes", platform, directory, ...jars], { stdin: "ignore", stderr: "inherit" })).pipe(
    Effect.mapError((error) => TypesFailed.make({ reason: `Generating the ${platformNames[platform]} types: ${error.message}` })),
  );
  const resolved = { version: pinned.version, build: Number(pinned.build) };
  if (!String.includes(output, "up to date")) yield* Console.log(`Generated the types of ${platformNames[platform]} ${describeRelease(resolved)} into ${directory}`);
  return { platform, release: resolved, directory } satisfies GeneratedTypes;
});

/** The types of every platform `named` names, generated where needed. */
export const generateAll = Effect.fn("generateAll")(function* (named: ReadonlyArray<readonly [Versioned, PlatformRelease]>) {
  if (named.length === 0) return [];
  const using = yield* generator;
  return yield* Effect.forEach(named, ([platform, release]) => generateWith(using, platform, release), { concurrency: 1 });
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
    if (generated.length === 0) return yield* Console.log("The project has no Paper or Velocity bundle with a types/<platform> folder: no platform types to generate");
    yield* Console.log(`The project is typed for ${Array.join(Array.map(generated, ({ platform, release }) => `${platformNames[platform]} ${describeRelease(release)}`), " and ")}`);
  })
).pipe(Command.withDescription(
  "Generate the project's platform types for the versions its vite.config.ts names (paper.version, velocity.version) into types/, without a server: from that build's jars, " +
    "downloaded from PaperMC once, with the generator the runtimes use. Kept in the Minekube home for every project. mk dev runs it first.",
));
