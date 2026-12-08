/**
 * What `d` offers where a deploy cannot go yet: the target it writes into `vite.config.ts`, the diff it shows first,
 * and the network name it offers for a project.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Option, Path, Result } from "effect";
import { diffLines, networkNameOf, setupOptions, withTarget, writeTarget } from "./deploy-setup.ts";
import { initConfig, noTarget } from "./dev-tui/fixtures.ts";
import * as Project from "./project.ts";

const prod = { name: "prod", network: "play", selector: "*" };

describe("the target d writes", () => {
  test("takes the place of the commented targets of mk init", () => {
    const written = Option.getOrThrow(withTarget({ source: initConfig, target: prod }));
    expect(written).toContain('      targets: {\n        prod: { network: "play", selector: "*" },\n      },\n    }),');
    expect(written).not.toContain("// targets");
    // The comment that says what a target is stays.
    expect(written).toContain("// Where `mk deploy` rolls the bundles out");
  });

  test("goes first into minekube({ where nothing marks its place", () => {
    const source = 'export default defineConfig({\n  plugins: [\n    minekube({\n      bundles: { game: { platform: "paper", entry: "src/game.ts" } },\n    }),\n  ],\n});\n';
    expect(Option.getOrThrow(withTarget({ source, target: prod }))).toBe(
      'export default defineConfig({\n  plugins: [\n    minekube({\n      targets: {\n        prod: { network: "play", selector: "*" },\n      },\n      bundles: { game: { platform: "paper", entry: "src/game.ts" } },\n    }),\n  ],\n});\n',
    );
  });

  test("is never a second targets, nor a guess where minekube({ is not", () => {
    expect(withTarget({ source: '    minekube({\n      targets: { staging: { network: "a", selector: "*" } },\n    }),', target: prod })).toEqual(Option.none());
    expect(withTarget({ source: "export default minekube(options);", target: prod })).toEqual(Option.none());
  });

  test("quotes what it writes", () => {
    expect(Option.getOrThrow(withTarget({ source: initConfig, target: { ...prod, selector: 'game in ("a")' } }))).toContain('selector: "game in (\\"a\\")"');
  });

  test("shows as a diff: what goes, what comes, two kept lines around", () => {
    const lines = diffLines({ before: initConfig, after: Option.getOrThrow(withTarget({ source: initConfig, target: prod })) });
    expect(Array.map(lines, ({ mark }) => mark)).toEqual(["…", " ", " ", "-", "-", "-", "+", "+", "+", " ", " ", "…"]);
    expect(lines[6]?.text).toBe("      targets: {");
    expect(Array.map(diffLines({ before: "a\nb", after: "a\nc", context: 0 }), ({ mark, text }) => `${mark}${text}`)).toEqual(["…", "-b", "+c"]);
  });
});

describe("what the panel offers", () => {
  test("the account's networks, then one named after the project", () => {
    expect(setupOptions(noTarget)).toEqual([{ network: "play", create: false }, { network: "my-game", create: true }]);
    expect(setupOptions({ ...noTarget, why: "noNetwork", network: "arena", create: "arena" })).toEqual([{ network: "arena", create: true }]);
    expect(setupOptions({ ...noTarget, why: "notYours", create: null })).toEqual([]);
  });

  test("a network named after the project's folder", () => {
    expect(networkNameOf("My Game")).toBe("my-game");
    expect(networkNameOf("___")).toBe("my-game");
  });
});

describe("writeTarget", () => {
  const inProject = <A, E>(source: string, then: (root: string) => Effect.Effect<A, E, BunServices.BunServices>) =>
    Effect.runPromise(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // In the CLI's package, so the project resolves @minekube/vite as one from `mk init` does.
      const root = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".deploy-test-setup-" });
      yield* fs.writeFileString(path.join(root, "vite.config.ts"), source);
      return yield* then(root);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)));

  test("writes a target the configuration then names", () =>
    inProject(initConfig, (root) =>
      Effect.gen(function* () {
        yield* writeTarget(root, prod);
        const config = yield* Project.config(root);
        expect(config.targets).toEqual({ prod: { network: "play", selector: "*" } });
      })));

  test("leaves the file as it was where it cannot", () =>
    inProject("export default minekube(options);\n", (root) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const written = yield* Effect.result(writeTarget(root, prod));
        expect(Result.isFailure(written)).toBe(true);
        if (Result.isFailure(written)) expect(written.failure.message).toContain('add targets: { prod: { network: "play", selector: "*" } }');
        const after = yield* fs.readFileString(path.join(root, "vite.config.ts"));
        expect(after).toBe("export default minekube(options);\n");
      })));
});
