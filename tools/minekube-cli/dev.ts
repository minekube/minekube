import { Console, Data, Duration, Effect, FileSystem, Path, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { Argument, Command, Flag } from "effect/cli";

export class BuildFailed extends Data.TaggedError("BuildFailed")<{ readonly message: string }> {}

export const defaultServer = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(import.meta.dirname, "../../.dev/server");
});

/** The dev network `mk server --network` runs: `velocity`, `lobby` and `arena` directories. */
export const defaultNetwork = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(import.meta.dirname, "../../.dev/network");
});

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
  yield* fs.writeFileString(wrapper, [
    `import ${JSON.stringify(prelude)};`,
    `import bundle from ${JSON.stringify(entry)};`,
    `globalThis.minekubeBundle = bundle;`,
    "",
  ].join("\n"));
  const result = yield* Effect.tryPromise({
    try: () => Bun.build({ entrypoints: [wrapper], target: "browser", format: "iife", throw: false }),
    catch: (cause) => new BuildFailed({ message: String(cause) }),
  });
  const output = result.outputs[0];
  if (!result.success || output === undefined) {
    return yield* new BuildFailed({ message: result.logs.map(String).join("\n") || "Bun produced no bundle" });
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
export const installGame = (server: string, id: string, bundle: string) => install(`${server}/plugins/MinekubeGames/games`, id, bundle);

/** Installs a network bundle on the Velocity proxy in `proxy`. */
export const installNetwork = (proxy: string, id: string, bundle: string) => install(`${proxy}/plugins/minekube-network/bundles`, id, bundle);

const serverFlag = Flag.String("server").pipe(
  Flag.optional,
  Flag.withDescription("Server directory to install a game into. Defaults to the monorepo's .dev/server."),
);

const proxyFlag = Flag.String("proxy").pipe(
  Flag.optional,
  Flag.withDescription("Velocity directory to install a network bundle into. Defaults to the monorepo's .dev/network/velocity (`mk server --network`)."),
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

    const parts: Array<Part> = [];
    if (yield* fs.exists(path.join(project, "src/game.ts"))) {
      parts.push({ label: "game", build: buildGame(project), install: (bundle) => installGame(gameServer, id, bundle), sdk: "@minekube/games", sources: "src" });
    }
    if (yield* fs.exists(path.join(project, "network/velocity.ts"))) {
      parts.push({ label: "network", build: buildNetwork(project), install: (bundle) => installNetwork(networkProxy, id, bundle), sdk: "@minekube/network", sources: "network" });
    }
    if (parts.length === 0) return yield* Console.error(`${project} has neither src/game.ts (a game) nor network/velocity.ts (a network bundle).`);

    const deploy = Effect.forEach(parts, (part) =>
      Effect.gen(function* () {
        const started = Date.now();
        const bundle = yield* part.build;
        const installed = yield* part.install(bundle);
        yield* Console.log(`${id} ${part.label}: installed ${(bundle.length / 1024).toFixed(0)} KB in ${Date.now() - started} ms (${installed})`);
      }).pipe(
        Effect.catchTag("BuildFailed", ({ message }) => Console.error(`${id} ${part.label}: build failed\n${message}`)),
        Effect.catch((error) => Console.error(`${id} ${part.label}: install failed: ${error}`)),
      ), { discard: true });

    yield* deploy;
    // The SDKs as this project resolves them: the workspaces in the Minekube repo, the installed packages elsewhere.
    const sources = new Set<string>();
    for (const part of parts) {
      const sdk = yield* fs.realPath(path.dirname(Bun.resolveSync(`${part.sdk}/package.json`, project)));
      const runtime = yield* fs.realPath(path.dirname(Bun.resolveSync("@minekube/runtime/package.json", sdk)));
      for (const source of [path.join(project, part.sources), path.join(sdk, "src"), path.join(runtime, "src")]) sources.add(source);
    }
    yield* Console.log(`Watching ${[...sources].join(" and ")}. Save a file to reload.`);
    yield* Stream.mergeAll([...sources].map((source) => fs.watch(source, { recursive: true })), { concurrency: "unbounded" }).pipe(
      Stream.debounce(Duration.millis(100)),
      Stream.runForEach(() => deploy),
    );
  }),
).pipe(Command.withDescription("Build a game (src/game.ts) and a network bundle (network/velocity.ts), install them on the dev server and the dev proxy, and reinstall on every change."));
