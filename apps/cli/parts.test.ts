/**
 * One writer for a project's parts: `mk init --game` followed by `mk add proxy` writes what `mk init --game --proxy`
 * writes, file by file, and the reverse holds too, but for the order of the lines each part adds. alchemy.run.ts is
 * changed only where its parsed source says, and left alone, with the lines to add, when it is not shaped so.
 */
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Option, Order, Path, Record, Result, type Scope, String } from "effect";
import { BunServices } from "@effect/platform-bun";
import { sdkPackages } from "./installation.ts";
import { writeProject } from "./init.ts";
import { additionOf, type Part, platformsOf, writePart } from "./parts.ts";
import { addToStack, linesToAdd } from "./stack-edit.ts";

/** What each part is given as its version: the release's, but for the game, which asks for another Paper. */
const overrides: { readonly [P in Part]: Option.Option<string> } = { game: Option.some("1.21.8"), proxy: Option.none() };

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
    yield* writeProject({ directory, name: "my-game", api: Option.none(), network: Option.none(), sdk, parts: Array.map(parts, (part) => [part, overrides[part]] as const) });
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
      const added = yield* writePart({ directory: later, part: "proxy", override: overrides.proxy });
      expect(added).toMatchObject({ bundle: "proxy", linesToAdd: Option.none() });
      const [expected, actual] = [yield* files(both), yield* files(later)];
      expect(actual).toEqual(expected);
    })));

  test("mk init --proxy, then mk add game, writes the same files, each part's lines in the order they came", () =>
    run(Effect.gen(function* () {
      const both = yield* initialized(["game", "proxy"]);
      const later = yield* initialized(["proxy"]);
      yield* writePart({ directory: later, part: "game", override: overrides.game });
      const [expected, actual] = [yield* files(both), yield* files(later)];
      const lines = (text: string | undefined) => Array.sort(String.split(text ?? "", "\n"), Order.String);
      expect(Record.keys(actual)).toEqual(Record.keys(expected));
      expect(lines(actual["alchemy.run.ts"])).toEqual(lines(expected["alchemy.run.ts"]));
      for (const file of Record.keys(expected)) if (file !== "alchemy.run.ts") expect({ file, text: actual[file] }).toEqual({ file, text: expected[file] });
    })));

  test("refuses a part whose files exist, and overwrites none", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* initialized(["game"]);
      yield* fs.makeDirectory(path.join(directory, "proxy"));
      yield* fs.writeFileString(path.join(directory, "proxy/velocity.ts"), "mine");
      const before = yield* files(directory);
      const refused = yield* Effect.flip(writePart({ directory, part: "proxy", override: overrides.proxy }));
      expect(refused.message).toContain("proxy/velocity.ts exists already, and mk add overwrites no file");
      const after = yield* files(directory);
      expect(after).toEqual(before);
    })));

  test("leaves an alchemy.run.ts it cannot place its lines in as it is, and says the lines", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* initialized(["game"]);
      const mine = "export default makeMyStack();\n";
      yield* fs.writeFileString(path.join(directory, "alchemy.run.ts"), mine);
      const added = yield* writePart({ directory, part: "proxy", override: overrides.proxy });
      const after = yield* fs.readFileString(path.join(directory, "alchemy.run.ts"));
      expect(after).toBe(mine);
      expect(added.linesToAdd).toEqual(Option.some(linesToAdd(additionOf("proxy", overrides.proxy))));
    })));

  test("a project from mk init names its network and stack after the project, and the parts it was asked for", () =>
    run(Effect.gen(function* () {
      const directory = yield* initialized(["game", "proxy"]);
      const text = (yield* files(directory))["alchemy.run.ts"] ?? "";
      expect(text).toContain("\"my-game\",\n");
      expect(text).toContain("{ name: stage === \"prod\" ? \"my-game\" : `my-game-${stage}` }");
      // The game's spec writes the Paper it was asked for; the proxy code none: it runs the release's Velocity.
      expect(text).toContain("Paper.spec({ memoryMiB: 1024, version: \"1.21.8\"");
      expect(text).toContain("Minekube.Deployment(\"Proxy\"");
      expect(text).not.toContain("Minekube.Velocity(");
    })));
});

describe("addToStack", () => {
  const proxy = additionOf("proxy", Option.none());
  const stack = (lines: ReadonlyArray<string>) => Array.join(lines, "\n");

  test("keeps the person's own lines and comments, after the last import and before the return", () => {
    const source = stack([
      "import * as Minekube from \"@minekube/alchemy\";",
      "import * as Alchemy from \"alchemy\"; // mine",
      "import { Effect } from \"effect\";",
      "import Game from \"./src/game.ts\";",
      "",
      "export default Alchemy.Stack(\"x\", { providers: Minekube.providers() }, Effect.gen(function* () {",
      "  const network = yield* Minekube.Network(\"Network\", { name: \"x\" });",
      "  // mine: what I want to see",
      "  return { network: network.name };",
      "}));",
      "",
    ]);
    expect(addToStack({ source, addition: proxy })).toEqual(Result.succeed(stack([
      "import * as Minekube from \"@minekube/alchemy\";",
      "import * as Alchemy from \"alchemy\"; // mine",
      "import { Effect } from \"effect\";",
      "import Game from \"./src/game.ts\";",
      "import ProxyBundle from \"./proxy/velocity.ts\";",
      "",
      "export default Alchemy.Stack(\"x\", { providers: Minekube.providers() }, Effect.gen(function* () {",
      "  const network = yield* Minekube.Network(\"Network\", { name: \"x\" });",
      "",
      ...Array.map(proxy.lines, (line) => (line === "" ? line : `  ${line}`)),
      "",
      "  // mine: what I want to see",
      "  return { network: network.name };",
      "}));",
      "",
    ])));
  });

  test("a stack without a return gets the lines at the end of its generator", () => {
    const source = stack([
      "import * as Minekube from \"@minekube/alchemy\";",
      "export default Alchemy.Stack(\"x\", {}, Effect.gen(function* () {",
      "  const network = yield* Minekube.Network(\"Network\", { name: \"x\" });",
      "}));",
      "",
    ]);
    const added = addToStack({ source, addition: proxy });
    expect(Result.isSuccess(added)).toBe(true);
    expect(Result.getOrElse(added, () => "")).toContain(`  const network = yield* Minekube.Network("Network", { name: "x" });\n  // The proxy code`);
  });

  test("gives the exact lines to add for a stack it cannot change safely", () => {
    const whole = [
      "// With the imports:",
      "import ProxyBundle from \"./proxy/velocity.ts\";",
      "// In the stack, before its return (after `const network`, which they use):",
      ...proxy.lines,
    ];
    const withoutNetwork = stack([
      "import * as Minekube from \"@minekube/alchemy\";",
      "export default Alchemy.Stack(\"x\", {}, Effect.gen(function* () {",
      "  return {};",
      "}));",
    ]);
    const declared = stack([
      "import * as Minekube from \"@minekube/alchemy\";",
      "import ProxyBundle from \"./proxy/velocity.ts\";",
      "export default Alchemy.Stack(\"x\", {}, Effect.gen(function* () {",
      "  const network = yield* Minekube.Network(\"Network\", { name: \"x\" });",
      "  return {};",
      "}));",
    ]);
    const noImports = stack([
      "export default Alchemy.Stack(\"x\", {}, Effect.gen(function* () {",
      "  const network = 1;",
      "  return Minekube;",
      "}));",
    ]);
    for (const source of ["export default 1;", "export default makeStack(options);", "this is not { TypeScript", withoutNetwork, declared, noImports]) {
      expect(addToStack({ source, addition: proxy })).toEqual(Result.fail(whole));
    }
  });
});

describe("platformsOf", () => {
  test("reads the platforms a project has from the SDK packages its package.json depends on", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* initialized(["game"]);
      const first = yield* platformsOf(directory);
      expect(first).toEqual(["paper"]);
      yield* writePart({ directory, part: "proxy", override: Option.none() });
      const second = yield* platformsOf(directory);
      expect(second).toEqual(["paper", "velocity"]);
      const bare = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(bare, "package.json"), "{}");
      const none = yield* platformsOf(bare);
      expect(none).toEqual([]);
    })));
});
