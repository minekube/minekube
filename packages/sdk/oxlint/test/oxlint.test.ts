/**
 * Minekube's Oxlint rules, as Oxlint runs them on a project's files: `Java.type` only as a top-level `const` with a
 * string literal, and GraalJS package objects nowhere as values, while the same names in type positions, the
 * generated types, stay allowed. (Oxlint's RuleTester runs on Node.js only, so the test runs Oxlint itself.)
 */
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Array, Effect, FileSystem, Path, Record, Schema, Stream, String, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(BunServices.layer)));

const plugin = `${import.meta.dir}/../src/index.js`;
const oxlint = `${import.meta.dir}/../../../../node_modules/oxlint/bin/oxlint`;

type Finding = "topLevel" | "literal" | "packages";

/** Each case a file of its own, with what the rules find in it, in order. */
const cases: Readonly<Record<string, { readonly code: string; readonly finds: ReadonlyArray<Finding> }>> = {
  topLevelConst: { code: `const BlockPos = Java.type("net.minecraft.core.BlockPos");\nconst at = (x: number) => new BlockPos(x, 0, 0);`, finds: [] },
  exported: { code: `export const Player = Java.type("org.bukkit.entity.Player");`, finds: [] },
  computed: { code: `const Bukkit = Java["type"]("org.bukkit.Bukkit");`, finds: [] },
  otherType: { code: `const f = (registry: { type(name: string): unknown }) => registry.type("a");\nconst list = (args: unknown) => Java.from(args);`, finds: [] },
  inFunction: { code: `const at = (x: number) => new (Java.type("net.minecraft.core.BlockPos"))(x, 0, 0);`, finds: ["topLevel"] },
  inLoop: { code: `for (const name of ["a"]) { const C = Java.type("a.B"); }`, finds: ["topLevel"] },
  let: { code: `let BlockPos = Java.type("net.minecraft.core.BlockPos");`, finds: ["topLevel"] },
  member: { code: `const VERTEX = Java.type("a.ShaderType").VERTEX;`, finds: ["topLevel"] },
  statement: { code: `Java.type("java.lang.System").setProperty("java.awt.headless", "true");`, finds: ["topLevel"] },
  alias: { code: `const lookup = Java.type;`, finds: ["topLevel"] },
  variable: { code: `declare const name: string;\nconst C = Java.type(name);`, finds: ["literal"] },
  template: { code: "declare const name: string;\nconst C = Java.type(`a.${name}`);", finds: ["literal"] },
  both: { code: `const at = (name: string) => Java.type(name);`, finds: ["literal", "topLevel"] },
  typeAlias: { code: `export type Instance = net.minestom.server.instance.Instance;`, finds: [] },
  typeAnnotation: { code: `const greet = (player: org.bukkit.entity.Player): void => player.sendMessage("hi");`, finds: [] },
  typeQuery: { code: `export type Utils = typeof java.util;`, finds: [] },
  ownName: { code: `const at = (org: { name: string }) => org.name;`, finds: [] },
  valueChain: { code: `const Instance = net.minestom.server.instance.Instance;`, finds: ["packages"] },
  packages: { code: `const System = Packages.java.lang.System;`, finds: ["packages"] },
  newFromChain: { code: `const at = () => new java.util.ArrayList();`, finds: ["packages"] },
};

const Report = Schema.fromJsonString(Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ code: Schema.String, message: Schema.String, filename: Schema.String })),
}));

const finding = (message: string): Finding =>
  String.includes("string literal")(message) ? "literal" : String.includes("package object")(message) ? "packages" : "topLevel";

describe("Minekube's Oxlint rules", () => {
  test("find Java.type outside a top-level const, without a string literal, and package objects as values", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-oxlint-" });
      yield* fs.writeFileString(path.join(directory, ".oxlintrc.json"), `{
  "categories": { "correctness": "off" },
  "jsPlugins": ["${plugin}"],
  "rules": { "minekube/java-type": "error", "minekube/no-java-packages": "error" }
}
`);
      yield* Effect.forEach(Record.toEntries(cases), ([name, { code }]) => fs.writeFileString(path.join(directory, `${name}.ts`), `${code}\n`), { concurrency: 1, discard: true });
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [oxlint, "--format", "json", "."], { cwd: directory, stdin: "ignore", stderr: "inherit" }));
      const output = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString);
      yield* handle.exitCode;
      const { diagnostics } = yield* Schema.decodeEffect(Report)(output);
      const found = Record.map(cases, (_, name) =>
        Array.map(Array.filter(diagnostics, (diagnostic) => diagnostic.filename === `${name}.ts`), (diagnostic) => finding(diagnostic.message)));
      expect(found).toEqual(Record.map(cases, ({ finds }) => [...finds]));
      expect(Array.every(diagnostics, ({ code }) => String.startsWith("minekube(")(code))).toBe(true);
    })));
});
