/**
 * Where `mk dev` and `vite dev` put a project's bundles: the dev server (`mk server`) runs Paper bundles from its
 * games folder, the Minestom dev server (`mk server` in a Minestom project) Minestom bundles from its bundles folder, the dev network's proxy (`mk server --network`) Velocity bundles from its bundles folder, and each
 * client of the daemon (`mk daemon`) client bundles from its own. Each runtime watches its folder and swaps a bundle
 * when its file changes. Free of Vite, so `mk` and the tests use it as it is.
 */
import { Array, Config, Effect, FileSystem, Option, Order, Path, Schema } from "effect";
import { dual } from "effect/Function";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { mavenOf, type Platform, PlatformRelease, type Versioned } from "./Config.ts";
import { devDirectoriesIn } from "./DevSlot.ts";

/** Writes the bundle next to its final name, then renames it, so the runtime never reads half a file. */
export const install = Effect.fn("install")(function* (directory: string, name: string, source: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(directory, { recursive: true });
  const destination = path.join(directory, `${name}.js`);
  const temporary = path.join(directory, `.${name}.js.tmp`);
  yield* fs.writeFileString(temporary, source);
  yield* fs.rename(temporary, destination);
  return destination;
});

/** The dev servers a project's bundles go to while it is developed. */
export interface DevServers {
  /** The Paper dev server's directory (`mk server`). */
  readonly server: string;
  /** The Minestom dev server's directory (`mk server` in a Minestom project, or `--platform minestom`). */
  readonly minestom: string;
  /** The dev network's Velocity directory (`mk server --network`). */
  readonly proxy: string;
  /** The daemon's clients, a directory each (`mk daemon`). */
  readonly clients: string;
}

/** The folder a Paper server's runtime runs games from. */
export const gamesFolder = (server: string) => `${server}/plugins/Minekube/games`;

/** The folder a Minestom server's runtime runs games from. */
export const minestomBundlesFolder = (server: string) => `${server}/minekube/bundles`;

/** The folder a Velocity proxy's runtime runs proxy bundles from. */
export const proxyBundlesFolder = (proxy: string) => `${proxy}/plugins/minekube/bundles`;

/** The folders a bundle of `platform` goes to: one server, one proxy, or every client the daemon has made. */
export const folders = Effect.fn("folders")(function* (servers: DevServers, platform: Platform) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  switch (platform) {
    case "paper":
      return [gamesFolder(servers.server)];
    case "minestom":
      return [minestomBundlesFolder(servers.minestom)];
    case "velocity":
      return [proxyBundlesFolder(servers.proxy)];
    case "client": {
      if (!(yield* fs.exists(servers.clients))) return [];
      const clients = yield* fs.readDirectory(servers.clients);
      return Array.map(Array.sort(clients, Order.String), (client) => path.join(servers.clients, client, "minekube/bundles"));
    }
  }
});

/** Installs a bundle wherever its platform runs on this machine, and returns the files it wrote. */
export const installBundle = Effect.fn("installBundle")(function* (servers: DevServers, platform: Platform, name: string, source: string) {
  const directories = yield* folders(servers, platform);
  return yield* Effect.forEach(directories, (directory) => install(directory, name, source), { concurrency: 1 });
});

/**
 * The Minekube home, where `mk` keeps the dev servers: MINEKUBE_HOME if set, else `.dev` in a Minekube checkout (this
 * package in its `packages/vite`), else `~/.minekube`. The same rule as `mk`'s, for `vite dev` without `mk`.
 */
export const home = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configured = yield* Config.option(Config.String("MINEKUBE_HOME"));
  if (Option.isSome(configured)) return path.resolve(configured.value);
  const checkout = path.resolve(import.meta.dirname, "../../..");
  if (yield* fs.exists(path.join(checkout, "tools/minekube-cli/cli.ts"))) return path.join(checkout, ".dev");
  return path.join(homedir(), ".minekube");
}).pipe(Effect.orDie);

/** The dev servers of the dev slot MINEKUBE_DEV_SLOT names, in the Minekube home. */
export const devServers = Effect.flatMap(home, devDirectoriesIn).pipe(
  Effect.map(({ server, minestom, proxy, clients }): DevServers => ({ server, minestom, proxy, clients })),
);

/**
 * The file that says which release of its platform a folder holds: the types in a project's `types/<platform>`, and a
 * dev server (`mk server` writes it on start), so a project sees when either is not the version it names.
 */
export const releaseFile = "minekube-platform.json";

const ReleaseJson = Schema.fromJsonString(PlatformRelease, { space: 2 });

/** The release `directory` holds, if it says. */
export const readRelease = Effect.fn("readRelease")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(path.join(directory, releaseFile)).pipe(Effect.option);
  return Option.flatMap(text, Schema.decodeOption(ReleaseJson));
});

/** Records that `directory` holds `release`. */
export const writeRelease = Effect.fn("writeRelease")(function* (directory: string, release: PlatformRelease) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const json = yield* Schema.encodeEffect(ReleaseJson)(release);
  yield* fs.writeFileString(path.join(directory, releaseFile), `${json}\n`);
});

/** Whether `held`, a resolved release with its build, is what `wanted` names: its version, and its build if it names one. */
export const satisfies: {
  (wanted: PlatformRelease): (held: PlatformRelease) => boolean;
  (held: PlatformRelease, wanted: PlatformRelease): boolean;
} = dual(2, (held: PlatformRelease, wanted: PlatformRelease) => held.version === wanted.version && (wanted.build === undefined || held.build === wanted.build));

/** The plugin APIs a release types, by their coordinates in a fixed order. */
const pluginsOf = (release: PlatformRelease) => Array.sort(Array.map(release.plugins ?? [], mavenOf), Order.String);

/** Whether types generated for `held` are those `wanted` names: its version, its build if it names one, and the same plugin APIs. */
export const typesFor: {
  (wanted: PlatformRelease): (held: PlatformRelease) => boolean;
  (held: PlatformRelease, wanted: PlatformRelease): boolean;
} = dual(2, (held: PlatformRelease, wanted: PlatformRelease) => satisfies(held, wanted) && Array.join(pluginsOf(held), "\n") === Array.join(pluginsOf(wanted), "\n"));

/**
 * The platform type packages of a project, `types/<platform>` with a committed `package.json` (a `file:` dependency
 * of its own) to receive them: `mk` generates them for the version the project names. Nothing of Paper's,
 * Minestom's or Velocity's API ships with Minekube.
 */
export const typesFolder: {
  (platform: Versioned): (project: string) => string;
  (project: string, platform: Versioned): string;
} = dual(2, (project: string, platform: Versioned) => `${project}/types/${platform}`);

/** The files the generator writes for a platform's types. */
const typeFiles = (platform: Versioned) => [`${platform}.d.ts`, "index.d.ts", "schemas.ts"];

/** Types generated for a release of a platform, in `directory`. */
export interface GeneratedTypes {
  readonly platform: Versioned;
  readonly release: PlatformRelease;
  readonly directory: string;
}

/**
 * Copies the generated types into the project's `types/<platform>/` where the project has one, with the release they
 * are of, and returns the platforms it updated.
 */
export const copyTypes = Effect.fn("copyTypes")(function* (project: string, generated: ReadonlyArray<GeneratedTypes>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const updated: Versioned[] = [];
  for (const { platform, release, directory } of generated) {
    const target = typesFolder(project, platform);
    if (!(yield* fs.exists(path.join(target, "package.json")))) continue;
    let changed = false;
    for (const file of typeFiles(platform)) {
      const content = yield* fs.readFile(path.join(directory, file));
      const existing = yield* fs.readFile(path.join(target, file)).pipe(Effect.orElseSucceed(() => undefined));
      if (existing !== undefined && Buffer.from(existing).equals(Buffer.from(content))) continue;
      yield* fs.writeFile(path.join(target, file), content);
      changed = true;
    }
    const held = yield* readRelease(target);
    if (Option.isNone(held) || held.value.build !== release.build || !typesFor(held.value, release)) yield* writeRelease(target, release);
    if (changed) updated.push(platform);
  }
  return updated;
});

export class TypesInstallFailed extends Schema.TaggedError<TypesInstallFailed, { readonly brand: unique symbol }>()("TypesInstallFailed", { project: Schema.String, exitCode: Schema.Int }) {
  override get message() {
    return `bun install in ${this.project} exited with code ${this.exitCode}`;
  }
}

/** Copies the platform types into the project (`copyTypes`) and reinstalls when they changed, so `node_modules` has them. */
export const syncTypes = Effect.fn("syncTypes")(function* (project: string, generated: ReadonlyArray<GeneratedTypes>) {
  const updated = yield* copyTypes(project, generated);
  if (updated.length > 0) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // Bun, also when Vite runs on Node.
    const bun = process.versions.bun === undefined ? "bun" : process.execPath;
    const exitCode = yield* spawner.exitCode(ChildProcess.make(bun, ["install"], { cwd: project, stdin: "ignore", stdout: "ignore", stderr: "inherit" }));
    if (exitCode !== 0) return yield* TypesInstallFailed.make({ project, exitCode });
  }
  return updated;
});
