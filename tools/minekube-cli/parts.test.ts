/**
 * One writer for a project's parts: `mk init --game` followed by `mk add proxy` writes what `mk init --game --proxy`
 * writes, file by file, and the reverse holds too, but for the order of the lines each part adds. vite.config.ts is
 * changed only where its parsed source says, and left alone, with the lines to add, when it is not shaped so.
 */
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Option, Order, Path, Record, Result, type Scope, String } from "effect";
import { BunServices } from "@effect/platform-bun";
import { addToConfig, type Addition } from "./config-edit.ts";
import { sdkPackages } from "./installation.ts";
import { writeProject } from "./init.ts";
import { type Part, writePart } from "./parts.ts";

const versions: { readonly [P in Part]: string } = { game: "1.21.8", proxy: "3.4.1" };

/** The project `mk init` writes in a new folder `my-game` with `parts`, the SDK from vendor/ as a checkout packs it. */
const initialized = (parts: ReadonlyArray<Part>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "mk-parts-" });
    const directory = path.join(root, "my-game");
    const sdk = Record.fromEntries(Array.map(sdkPackages, ({ tarball }) => [tarball, `file:./vendor/${String.replace(tarball, /\.tgz$/, "-0123456789ab.tgz")}`] as const));
    yield* fs.makeDirectory(path.join(directory, "vendor"), { recursive: true });
    for (const specifier of Record.values(sdk)) yield* fs.writeFileString(path.join(directory, String.replace(specifier, "file:./", "")), "");
    yield* writeProject({ directory, name: "my-game", api: Option.none(), network: Option.none(), sdk, parts: Array.map(parts, (part) => [part, versions[part]] as const) });
    return directory;
  });

/** Every file under `directory` with its text, by path. */
const files = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const listed = yield* fs.readDirectory(directory, { recursive: true });
    const entries = Array.sort(listed, Order.String);
    const read = yield* Effect.forEach(entries, (entry) =>
      fs.stat(path.join(directory, entry)).pipe(
        Effect.flatMap((info) => (info.type === "File" ? Effect.map(fs.readFileString(path.join(directory, entry)), (text) => [[entry, text] as const]) : Effect.succeed([]))),
      ), { concurrency: 1 });
    return Record.fromEntries(Array.flatten(read));
  });

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each case is an entry point with folders of its own.
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(BunServices.layer)));

describe("mk add", () => {
  test("mk init --game, then mk add proxy, writes what mk init --game --proxy writes", () =>
    run(Effect.gen(function* () {
      const both = yield* initialized(["game", "proxy"]);
      const later = yield* initialized(["game"]);
      const added = yield* writePart({ directory: later, name: "my-game", part: "proxy", version: versions.proxy });
      expect(added).toMatchObject({ bundle: "my-game-proxy", linesToAdd: Option.none() });
      const [expected, actual] = [yield* files(both), yield* files(later)];
      expect(actual).toEqual(expected);
    })));

  test("mk init --proxy, then mk add game, writes the same files, each part's lines in the order they came", () =>
    run(Effect.gen(function* () {
      const both = yield* initialized(["game", "proxy"]);
      const later = yield* initialized(["proxy"]);
      yield* writePart({ directory: later, name: "my-game", part: "game", version: versions.game });
      const [expected, actual] = [yield* files(both), yield* files(later)];
      const lines = (text: string | undefined) => Array.sort(String.split(text ?? "", "\n"), Order.String);
      expect(Record.keys(actual)).toEqual(Record.keys(expected));
      expect(lines(actual["vite.config.ts"])).toEqual(lines(expected["vite.config.ts"]));
      for (const file of Record.keys(expected)) if (file !== "vite.config.ts") expect({ file, text: actual[file] }).toEqual({ file, text: expected[file] });
    })));

  test("refuses a part whose files exist, and overwrites none", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* initialized(["game"]);
      yield* fs.makeDirectory(path.join(directory, "proxy"));
      yield* fs.writeFileString(path.join(directory, "proxy/velocity.ts"), "mine");
      const before = yield* files(directory);
      const refused = yield* Effect.flip(writePart({ directory, name: "my-game", part: "proxy", version: versions.proxy }));
      expect(refused.message).toContain("proxy/velocity.ts exists already, and mk add overwrites no file");
      const after = yield* files(directory);
      expect(after).toEqual(before);
    })));
});

describe("addToConfig", () => {
  const proxy: Addition = { bundle: "x-proxy", platform: "velocity", entry: "proxy/velocity.ts", version: "3.4.1", instance: Option.none() };

  test("keeps the person's own lines and comments, and adds the comma a last member lacks", () => {
    const source = [
      "import { minekube } from \"@minekube/vite\";",
      "export default defineConfig({",
      "  plugins: [",
      "    other(),",
      "    minekube({",
      "      bundles: {",
      "        x: { platform: \"paper\", entry: \"src/game.ts\" } // mine",
      "      },",
      "      paper: { version: \"1.21.8\" }",
      "    }),",
      "  ],",
      "});",
      "",
    ];
    expect(addToConfig({ source: Array.join(source, "\n"), addition: proxy })).toEqual(Result.succeed(Array.join([
      "import { minekube } from \"@minekube/vite\";",
      "export default defineConfig({",
      "  plugins: [",
      "    other(),",
      "    minekube({",
      "      bundles: {",
      "        x: { platform: \"paper\", entry: \"src/game.ts\" }, // mine",
      "        \"x-proxy\": { platform: \"velocity\", entry: \"proxy/velocity.ts\" },",
      "      },",
      "      paper: { version: \"1.21.8\" },",
      "      velocity: { version: \"3.4.1\" },",
      "    }),",
      "  ],",
      "});",
      "",
    ], "\n")));
  });

  test("gives the lines to add for a file it cannot change safely", () => {
    for (const source of ["export default 1;", "export default defineConfig(({ mode }) => ({ plugins: [minekube(options)] }));", "this is not { TypeScript"]) {
      expect(addToConfig({ source, addition: proxy })).toEqual(Result.fail([
        "// In bundles:",
        "\"x-proxy\": { platform: \"velocity\", entry: \"proxy/velocity.ts\" },",
        "// Next to bundles, unless the project names this platform's version already:",
        "velocity: { version: \"3.4.1\" },",
      ]));
    }
  });
});
