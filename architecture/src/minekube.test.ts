import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Array, Effect, FileSystem, Graph, Option, Schema, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Architecture from "./Architecture.ts";
import * as Laws from "./Laws.ts";
import { minekube, OldTree } from "./minekube.ts";
import * as Model from "./Model.ts";
import { principleLaws } from "./principles.ts";
import * as Report from "./Report.ts";

test("Minekube's architecture satisfies every law", () => Effect.runPromise(Laws.check(minekube, Laws.all(principleLaws))));

test("every node and edge decodes by its Schema, and the graph round-trips through its snapshot", () =>
  Effect.runPromise(Effect.gen(function* () {
    yield* Architecture.validate(minekube);
    const encoded = yield* Architecture.snapshot(minekube);
    const decoded = yield* Schema.decodeUnknownEffect(Model.Snapshot)(encoded);
    expect(Graph.nodeCount(Graph.fromSnapshot(decoded))).toBe(minekube.entries.length);
  })));

test("every path a block takes from the old tree exists there", () =>
  Effect.runPromise(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const files = yield* spawner.lines(ChildProcess.make("git", ["ls-tree", "-r", "--name-only", OldTree]));
    const exists = (path: string) => Array.some(files, (file) => file === path || String.startsWith(`${path}/`)(file));
    const taken = Array.flatMap(minekube.entries, ({ node }) => {
      if (node._tag === "Block" && node.origin._tag === "Old") return node.origin.paths;
      if (node._tag === "Retired") return node.where;
      return [];
    });
    expect(Array.filter(taken, (path) => !exists(path))).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))));

test("the build order puts everything after what it needs", () =>
  Effect.runPromise(Effect.sync(() => {
    const order = Array.map(Report.buildOrder(minekube), (entry) => entry.id);
    const position = new Map(Array.map(order, (id, index) => [id, index] as const));
    const late = Array.filter(minekube.edges, (edge) => edge.relation._tag === "Uses" && (position.get(edge.to) ?? -1) > (position.get(edge.from) ?? -1));
    expect(late).toEqual([]);
  })));

test("every block's folder has its brief in AGENTS.md, as the graph generates it, and a CLAUDE.md that imports it", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = new URL("../..", import.meta.url).pathname;
    const stale = yield* Effect.filter(Report.scaffold(minekube), ({ folder, brief }) =>
      Effect.all([fs.readFileString(`${root}${folder}/AGENTS.md`), fs.readFileString(`${root}${folder}/CLAUDE.md`)], { concurrency: 2 }).pipe(
        Effect.map(([agents, claude]) => Report.agentsFile(Option.some(agents), brief) !== agents || !String.includes(Report.briefMarkers.start)(agents) || claude !== Report.claudeFile),
        Effect.orElseSucceed(() => true),
      ), { concurrency: 8 });
    expect(Array.map(stale, ({ folder }) => folder)).toEqual([]);
  }).pipe(Effect.provide(BunServices.layer))));

test("packages are named as Effect names its own, and no two share a name", () =>
  Effect.runPromise(Effect.sync(() => {
    expect(Array.map(["packages/minekube", "packages/platform/paper", "packages/types/minecraft", "packages/cli", "services/parties", "crates/node"], Report.packageName))
      .toEqual([Option.some("minekube"), Option.some("@minekube/platform-paper"), Option.some("@minekube/types-minecraft"), Option.some("@minekube/cli"), Option.some("@minekube/parties"), Option.none()]);
    const names = Array.flatMap(minekube.entries, ({ node }) => (node._tag === "Block" ? Array.flatMap(node.at ?? [], (path) => Option.toArray(Report.packageName(path))) : []));
    expect(Array.dedupe(names).length).toBe(names.length);
  })));

test("AGENTS.md shows the tree the graph lays out", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const agents = yield* fs.readFileString(new URL("../../AGENTS.md", import.meta.url).pathname);
    expect(agents).toContain(Report.treeMarkers.start);
    expect(Report.withTree(agents, minekube)).toBe(agents);
  }).pipe(Effect.provide(BunServices.layer))));
