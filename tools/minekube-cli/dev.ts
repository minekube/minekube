import { Console, Data, Duration, Effect, FileSystem, Path, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";

export class BuildFailed extends Data.TaggedError("BuildFailed")<{ readonly message: string }> {}

export const defaultServer = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(import.meta.dirname, "../../.dev/server");
});

/** Bundles a game for the server's JS context: prelude first, then the game's default export. */
export const buildGame = Effect.fn("buildGame")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = path.resolve(directory);
  const entry = path.join(project, "src/game.ts");
  const wrapper = path.join(project, ".minekube/entry.ts");
  yield* fs.makeDirectory(path.dirname(wrapper), { recursive: true });
  yield* fs.writeFileString(wrapper, [
    `import "@minekube/games/prelude";`,
    `import game from ${JSON.stringify(entry)};`,
    `globalThis.minekubeBundle = game;`,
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

/** Writes the bundle next to its final name, then renames it, so the runtime never reads half a file. */
export const installGame = Effect.fn("installGame")(function* (server: string, id: string, bundle: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const games = path.join(server, "plugins/MinekubeGames/games");
  yield* fs.makeDirectory(games, { recursive: true });
  const destination = path.join(games, `${id}.js`);
  const temporary = path.join(games, `.${id}.js.tmp`);
  yield* fs.writeFileString(temporary, bundle);
  yield* fs.rename(temporary, destination);
  return destination;
});

const serverFlag = Flag.String("server").pipe(
  Flag.optional,
  Flag.withDescription("Server directory to install into. Defaults to the monorepo's .dev/server."),
);

export const devCommand = Command.make("dev", {
  directory: Argument.String("directory").pipe(Argument.withDefault(".")),
  server: serverFlag,
}, ({ directory, server }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = path.resolve(directory);
    const id = path.basename(project);
    const target = server._tag === "Some" ? path.resolve(server.value) : yield* defaultServer;

    const deploy = Effect.gen(function* () {
      const started = Date.now();
      const bundle = yield* buildGame(project);
      yield* installGame(target, id, bundle);
      yield* Console.log(`${id}: installed ${(bundle.length / 1024).toFixed(0)} KB in ${Date.now() - started} ms`);
    }).pipe(Effect.catchTag("BuildFailed", ({ message }) => Console.error(`${id}: build failed\n${message}`)));

    yield* deploy;
    // The SDK as this project resolves it: the workspace in the Minekube repo, the installed package elsewhere.
    const sdk = path.join(yield* fs.realPath(path.dirname(Bun.resolveSync("@minekube/games/package.json", project))), "src");
    const sources = [path.join(project, "src"), sdk];
    yield* Console.log(`Watching ${sources.join(" and ")}. Save a file to reload the game.`);
    yield* Stream.mergeAll(sources.map((source) => fs.watch(source, { recursive: true })), { concurrency: "unbounded" }).pipe(
      Stream.debounce(Duration.millis(100)),
      Stream.runForEach(() => deploy),
    );
  }),
).pipe(Command.withDescription("Build a game, install it on the dev server, and reinstall it on every change."));
