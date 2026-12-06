import { Array, Clock, Console, Duration, Effect, FileSystem, Path, Schema, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { home } from "./installation.ts";

export class BuildFailed extends Schema.TaggedError<BuildFailed, { readonly brand: unique symbol }>()("BuildFailed", { message: Schema.String }) {}

/** `value` as a JavaScript (and JSON) string literal; a string always encodes. */
const stringLiteral = (value: string) => Schema.encodeEffect(Schema.fromJsonString(Schema.String))(value).pipe(Effect.orDie);

/** The dev server `mk server` runs, in the Minekube home. */
export const defaultServer = Effect.map(home, (root) => `${root}/server`);

/** The dev network `mk server --network` runs: `velocity`, `lobby` and `arena` directories, in the Minekube home. */
export const defaultNetwork = Effect.map(home, (root) => `${root}/network`);

export const defaultProxy = Effect.map(defaultNetwork, (network) => `${network}/velocity`);

/**
 * Bundles `entry` of `project` for a Minekube runtime's JS context: `prelude` first, then the
 * entry's default export as the bundle. The same for a game on the server and a bundle in a client.
 */
export const buildBundle = Effect.fn("buildBundle")(function* (project: string, entry: string, prelude: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // In the project, so the prelude resolves from its dependencies, and outside `src`, which `mk dev` watches.
  const wrapper = path.join(project, ".minekube", `${path.basename(entry, ".ts")}.entry.ts`);
  yield* fs.makeDirectory(path.dirname(wrapper), { recursive: true });
  const preludeLiteral = yield* stringLiteral(prelude);
  const entryLiteral = yield* stringLiteral(entry);
  yield* fs.writeFileString(wrapper, Array.join([
    `import ${preludeLiteral};`,
    `import bundle from ${entryLiteral};`,
    `globalThis.minekubeBundle = bundle;`,
    "",
  ], "\n"));
  const result = yield* Effect.tryPromise({
    try: () => Bun.build({ entrypoints: [wrapper], target: "browser", format: "iife", throw: false }),
    catch: (cause) => BuildFailed.make({ message: String(cause) }),
  });
  const output = result.outputs[0];
  if (!result.success || output === undefined) {
    return yield* BuildFailed.make({ message: Array.join(Array.map(result.logs, String), "\n") || "Bun produced no bundle" });
  }
  return yield* Effect.promise(() => output.text());
});

/** Bundles a game project's `src/game.ts` for the server. */
export const buildGame = Effect.fn("buildGame")(function* (directory: string) {
  const path = yield* Path.Path;
  const project = path.resolve(directory);
  return yield* buildBundle(project, path.join(project, "src/game.ts"), "@minekube/games/prelude");
});

/** Bundles a network project's `network/velocity.ts` for the Velocity proxy. */
export const buildNetwork = Effect.fn("buildNetwork")(function* (directory: string) {
  const path = yield* Path.Path;
  const project = path.resolve(directory);
  return yield* buildBundle(project, path.join(project, "network/velocity.ts"), "@minekube/network/prelude");
});

/** Writes the bundle next to its final name, then renames it, so the runtime never reads half a file. */
const install = Effect.fn("install")(function* (directory: string, id: string, bundle: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(directory, { recursive: true });
  const destination = path.join(directory, `${id}.js`);
  const temporary = path.join(directory, `.${id}.js.tmp`);
  yield* fs.writeFileString(temporary, bundle);
  yield* fs.rename(temporary, destination);
  return destination;
});

/** Installs a game bundle on the Paper server in `server`. */
export const installGame = Effect.fn("installGame")(function* (server: string, id: string, bundle: string) {
  return yield* install(`${server}/plugins/MinekubeGames/games`, id, bundle);
});

/** Installs a network bundle on the Velocity proxy in `proxy`. */
export const installNetwork = Effect.fn("installNetwork")(function* (proxy: string, id: string, bundle: string) {
  return yield* install(`${proxy}/plugins/minekube-network/bundles`, id, bundle);
});

/**
 * The platform type packages a project gets from the servers it runs on: each runtime writes the types of its
 * server into `types` in its plugin folder, and a project has `types/<package>/package.json` (a `file:`
 * dependency of its own) to receive them. Nothing of Paper's or Velocity's API ships with Minekube.
 */
export const platformTypes = [
  { name: "paper", plugin: "plugins/MinekubeGames/types" },
  { name: "velocity", plugin: "plugins/minekube-network/types" },
] as const;

/** The files a runtime writes for a platform's types. */
const typeFiles = (name: string) => [`${name}.d.ts`, "index.d.ts", "schemas.ts"];

export type TypeSources = Partial<Record<typeof platformTypes[number]["name"], string>>;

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

/** Copies the platform types into the project (`copyTypes`) and reinstalls when they changed, so `node_modules` has them. */
export const syncTypes = Effect.fn("syncTypes")(function* (project: string, sources: TypeSources) {
  const updated = yield* copyTypes(project, sources);
  if (updated.length > 0) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(ChildProcess.make(process.execPath, ["install"], { cwd: project, stdin: "ignore", stdout: "ignore", stderr: "inherit" }));
    if (exitCode !== 0) return yield* BuildFailed.make({ message: `bun install in ${project} exited with code ${exitCode}` });
  }
  return updated;
});

const serverFlag = Flag.String("server").pipe(
  Flag.optional,
  Flag.withDescription("Server directory to install a game into. Defaults to the dev server, `server` in the Minekube home (~/.minekube, .dev in a Minekube checkout, or MINEKUBE_HOME)."),
);

const proxyFlag = Flag.String("proxy").pipe(
  Flag.optional,
  Flag.withDescription("Velocity directory to install a network bundle into. Defaults to the dev network's proxy (`mk server --network`), `network/velocity` in the Minekube home."),
);

/** What a project builds: a game (`src/game.ts`) for Paper, a network bundle (`network/velocity.ts`) for Velocity, or both. */
interface Part {
  readonly label: string;
  readonly build: Effect.Effect<string, BuildFailed | PlatformError, FileSystem.FileSystem | Path.Path>;
  readonly install: (bundle: string) => Effect.Effect<string, PlatformError, FileSystem.FileSystem | Path.Path>;
  /** The SDK package the part's bundle imports, whose sources are watched with the project's. */
  readonly sdk: string;
  readonly sources: string;
}

export const devCommand = Command.make("dev", {
  directory: Argument.String("directory").pipe(Argument.withDefault(".")),
  server: serverFlag,
  proxy: proxyFlag,
}, ({ directory, server, proxy }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = path.resolve(directory);
    const id = path.basename(project);
    const gameServer = server._tag === "Some" ? path.resolve(server.value) : yield* defaultServer;
    const networkProxy = proxy._tag === "Some" ? path.resolve(proxy.value) : yield* defaultProxy;

    const parts: Part[] = [];
    if (yield* fs.exists(path.join(project, "src/game.ts"))) {
      parts.push({ label: "game", build: buildGame(project), install: (bundle) => installGame(gameServer, id, bundle), sdk: "@minekube/games", sources: "src" });
    }
    if (yield* fs.exists(path.join(project, "network/velocity.ts"))) {
      parts.push({ label: "network", build: buildNetwork(project), install: (bundle) => installNetwork(networkProxy, id, bundle), sdk: "@minekube/network", sources: "network" });
    }
    if (parts.length === 0) return yield* Console.error(`${project} has neither src/game.ts (a game) nor network/velocity.ts (a network bundle).`);

    const updated = yield* syncTypes(project, {
      paper: path.join(gameServer, platformTypes[0].plugin),
      velocity: path.join(networkProxy, platformTypes[1].plugin),
    });
    for (const { name } of platformTypes) {
      const types = path.join(project, "types", name);
      if (updated.includes(name)) yield* Console.log(`Copied the ${name === "paper" ? "dev server's" : "dev proxy's"} types into ${types}`);
      else if ((yield* fs.exists(path.join(types, "package.json"))) && !(yield* fs.exists(path.join(types, `${name}.d.ts`)))) {
        yield* Console.error(`${types} has no types yet: the ${name === "paper" ? "dev server (`mk server`)" : "dev network (`mk server --network`)"} writes them when it starts. Start it, then run \`mk dev\` again.`);
      }
    }

    const deploy = Effect.forEach(parts, (part) =>
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        const bundle = yield* part.build;
        const installed = yield* part.install(bundle);
        const finished = yield* Clock.currentTimeMillis;
        yield* Console.log(`${id} ${part.label}: installed ${(bundle.length / 1024).toFixed(0)} KB in ${finished - started} ms (${installed})`);
      }).pipe(
        Effect.catchTag("BuildFailed", ({ message }) => Console.error(`${id} ${part.label}: build failed\n${message}`)),
        Effect.catch((error) => Console.error(`${id} ${part.label}: install failed: ${String(error)}`)),
      ), { concurrency: 1, discard: true });

    yield* deploy;
    // The SDKs as this project resolves them: the workspaces in the Minekube repo, the installed packages elsewhere.
    const sources = new Set<string>();
    for (const part of parts) {
      const sdk = yield* fs.realPath(path.dirname(Bun.resolveSync(`${part.sdk}/package.json`, project)));
      const runtime = yield* fs.realPath(path.dirname(Bun.resolveSync("@minekube/runtime/package.json", sdk)));
      for (const source of [path.join(project, part.sources), path.join(sdk, "src"), path.join(runtime, "src")]) sources.add(source);
    }
    yield* Console.log(`Watching ${Array.join(sources, " and ")}. Save a file to reload.`);
    yield* Stream.mergeAll(Array.map([...sources], (source) => fs.watch(source, { recursive: true })), { concurrency: "unbounded" }).pipe(
      Stream.debounce(Duration.millis(100)),
      Stream.runForEach(() => deploy),
    );
  }),
).pipe(Command.withDescription("Build a game (src/game.ts) and a network bundle (network/velocity.ts), install them on the dev server and the dev proxy, and reinstall on every change."));
