/**
 * Where `mk dev` and `vite dev` put a project's bundles: the dev server (`mk server`) runs Paper bundles from its
 * games folder, the dev network's proxy (`mk server --network`) Velocity bundles from its bundles folder, and each
 * client of the daemon (`mk daemon`) client bundles from its own. Each runtime watches its folder and swaps a bundle
 * when its file changes. Free of Vite, so `mk` and the tests use it as it is.
 */
import { Array, Config, Effect, FileSystem, Option, Order, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import type { Platform } from "./Config.ts";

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
  /** The dev network's Velocity directory (`mk server --network`). */
  readonly proxy: string;
  /** The daemon's clients, a directory each (`mk daemon`). */
  readonly clients: string;
}

/** The folder a Paper server's runtime runs games from. */
export const gamesFolder = (server: string) => `${server}/plugins/Minekube/games`;

/** The folder a Velocity proxy's runtime runs network bundles from. */
export const networkBundlesFolder = (proxy: string) => `${proxy}/plugins/minekube/bundles`;

/** The folders a bundle of `platform` goes to: one server, one proxy, or every client the daemon has made. */
export const folders = Effect.fn("folders")(function* (servers: DevServers, platform: Platform) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  switch (platform) {
    case "paper":
      return [gamesFolder(servers.server)];
    case "velocity":
      return [networkBundlesFolder(servers.proxy)];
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

/** The dev servers in the Minekube home `root`. */
export const devServersIn = (root: string): DevServers => ({ server: `${root}/server`, proxy: `${root}/network/velocity`, clients: `${root}/clients` });

/**
 * The platform type packages a project gets from the servers it runs on: each runtime writes the types of its
 * server into `types` in its plugin folder, and a project has `types/<package>/package.json` (a `file:`
 * dependency of its own) to receive them. Nothing of Paper's or Velocity's API ships with Minekube.
 */
export const platformTypes = [
  { name: "paper", plugin: "plugins/Minekube/types" },
  { name: "velocity", plugin: "plugins/minekube/types" },
] as const;

/** The files a runtime writes for a platform's types. */
const typeFiles = (name: string) => [`${name}.d.ts`, "index.d.ts", "schemas.ts"];

export type TypeSources = Partial<Record<typeof platformTypes[number]["name"], string>>;

/** Where the dev servers keep their types. */
export const typeSources = (servers: DevServers): TypeSources => ({
  paper: `${servers.server}/${platformTypes[0].plugin}`,
  velocity: `${servers.proxy}/${platformTypes[1].plugin}`,
});

/**
 * Copies the platform types from `sources` (the folders holding them, by package) into the project's
 * `types/<package>/` where the project has one, and returns the packages it updated.
 */
export const copyTypes = Effect.fn("copyTypes")(function* (project: string, sources: TypeSources) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const updated: string[] = [];
  for (const { name } of platformTypes) {
    const source = sources[name];
    const target = path.join(project, "types", name);
    if (source === undefined || !(yield* fs.exists(path.join(target, "package.json")))) continue;
    if (!(yield* fs.exists(path.join(source, `${name}.d.ts`)))) continue;
    let changed = false;
    for (const file of typeFiles(name)) {
      const content = yield* fs.readFile(path.join(source, file));
      const existing = yield* fs.readFile(path.join(target, file)).pipe(Effect.orElseSucceed(() => undefined));
      if (existing !== undefined && Buffer.from(existing).equals(Buffer.from(content))) continue;
      yield* fs.writeFile(path.join(target, file), content);
      changed = true;
    }
    if (changed) updated.push(name);
  }
  return updated;
});

export class TypesInstallFailed extends Schema.TaggedError<TypesInstallFailed, { readonly brand: unique symbol }>()("TypesInstallFailed", { project: Schema.String, exitCode: Schema.Int }) {
  override get message() {
    return `bun install in ${this.project} exited with code ${this.exitCode}`;
  }
}

/** Copies the platform types into the project (`copyTypes`) and reinstalls when they changed, so `node_modules` has them. */
export const syncTypes = Effect.fn("syncTypes")(function* (project: string, sources: TypeSources) {
  const updated = yield* copyTypes(project, sources);
  if (updated.length > 0) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // Bun, also when Vite runs on Node.
    const bun = process.versions.bun === undefined ? "bun" : process.execPath;
    const exitCode = yield* spawner.exitCode(ChildProcess.make(bun, ["install"], { cwd: project, stdin: "ignore", stdout: "ignore", stderr: "inherit" }));
    if (exitCode !== 0) return yield* TypesInstallFailed.make({ project, exitCode });
  }
  return updated;
});
