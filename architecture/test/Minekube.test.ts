import { BunServices } from "@effect/platform-bun";
import { expect, layer } from "@effect/vitest";
import { Array, Effect, FileSystem, Graph, Option, Schema, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Architecture from "../src/Architecture.ts";
import * as Laws from "../src/Laws.ts";
import * as Layout from "../src/Layout.ts";
import { minekube, OldTree } from "../src/Minekube.ts";
import * as Model from "../src/Model.ts";
import { principleLaws } from "../src/Principles.ts";
import * as Report from "../src/Report.ts";
import * as Work from "../src/Work.ts";

// The tests read the tree and run git, through Bun's FileSystem and ChildProcessSpawner.
layer(BunServices.layer)((it) => {
  it.effect("Minekube's architecture satisfies every law", () => Laws.check(minekube, Laws.all(principleLaws)));

  it.effect("every node and edge decodes by its Schema, and the graph round-trips through its snapshot", () =>
    Effect.gen(function* () {
      yield* Architecture.validate(minekube);
      const encoded = yield* Architecture.snapshot(minekube);
      const decoded = yield* Schema.decodeUnknownEffect(Model.Snapshot)(encoded);
      expect(Graph.nodeCount(Graph.fromSnapshot(decoded))).toBe(minekube.entries.length);
    }));

  it.effect("every path a block takes from the old tree exists there", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const files = yield* spawner.lines(ChildProcess.make("git", ["ls-tree", "-r", "--name-only", OldTree]));
      const exists = (path: string) => Array.some(files, (file) => file === path || String.startsWith(`${path}/`)(file));
      const taken = Array.flatMap(minekube.entries, ({ node }) => {
        if (node._tag === "Block" && node.origin._tag === "Old") return node.origin.paths;
        if (node._tag === "Feature") return node.formerly ?? [];
        if (node._tag === "Retired") return node.where;
        return [];
      });
      expect(Array.filter(taken, (path) => !exists(path))).toEqual([]);
    }));

  it.effect("the build order puts everything after what it needs", () =>
    Effect.sync(() => {
      const order = Array.map(Report.buildOrder(minekube), (entry) => entry.id);
      const position = new Map(Array.map(order, (id, index) => [id, index] as const));
      const late = Array.filter(minekube.edges, (edge) => edge.relation._tag === "Uses" && (position.get(edge.to) ?? -1) > (position.get(edge.from) ?? -1));
      expect(late).toEqual([]);
    }));

  it.effect("every block's folder has its brief in AGENTS.md, as the graph generates it, and a CLAUDE.md that imports it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = new URL("../..", import.meta.url).pathname;
      const stale = yield* Effect.filter(Report.scaffold(minekube), ({ folder, brief }) =>
        Effect.all([fs.readFileString(`${root}${folder}/AGENTS.md`), fs.readFileString(`${root}${folder}/CLAUDE.md`)], { concurrency: 2 }).pipe(
          Effect.map(([agents, claude]) => Report.agentsFile(Option.some(agents), brief) !== agents || !String.includes(Report.briefMarkers.start)(agents) || claude !== Report.claudeFile),
          Effect.orElseSucceed(() => true),
        ), { concurrency: 8 });
      expect(Array.map(stale, ({ folder }) => folder)).toEqual([]);
    }));

  it.effect("packages are named as Effect names its own, and no two share a name", () =>
    Effect.sync(() => {
      expect(Array.map(["packages/minekube", "packages/platform/paper", "packages/types/minecraft", "packages/cli", "services/parties", "crates/node"], Report.packageName))
        .toEqual([Option.some("minekube"), Option.some("@minekube/platform-paper"), Option.some("@minekube/types-minecraft"), Option.some("@minekube/cli"), Option.some("@minekube/parties"), Option.none()]);
      const names = Array.flatMap(minekube.entries, ({ node }) => (node._tag === "Block" ? Array.flatMap(node.at ?? [], (path) => Option.toArray(Report.packageName(path))) : []));
      expect(Array.dedupe(names).length).toBe(names.length);
    }));

  it.effect("every Tested finding names a test in its file, and no acceptance is skipped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = new URL("../..", import.meta.url).pathname;
      const read = (file: string) => fs.readFileString(`${root}${file}`).pipe(Effect.orElseSucceed(() => ""));
      /** A file, what it must contain and what it must not. */
      interface Claim {
        readonly id: string;
        readonly file: string;
        readonly needs: ReadonlyArray<string>;
        readonly refuses: ReadonlyArray<string>;
      }
      const claims = Array.flatMap(minekube.entries, ({ id, node }): ReadonlyArray<Claim> => {
        if (node._tag === "Finding" && node.evidence._tag === "Tested") return [{ id, file: node.evidence.file, needs: [`"${node.evidence.name}"`], refuses: [] }];
        if (node._tag === "Feature") return [{ id, file: `${Layout.roots.acceptance}/${id}.test.ts`, needs: [], refuses: [".skip("] }];
        return [];
      });
      const broken = yield* Effect.filter(claims, ({ file, needs, refuses }) =>
        Effect.map(read(file), (text) => !Array.every(needs, (need) => String.includes(need)(text)) || Array.some(refuses, (refused) => String.includes(refused)(text))), { concurrency: 8 });
      expect(Array.map(broken, ({ id }) => id)).toEqual([]);
    }));

  it.effect("the tree keeps its shape: every file is placed by a block and named as Effect names its own", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = new URL("../..", import.meta.url).pathname;
      const files = yield* spawner.lines(ChildProcess.make("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root }));
      expect(Layout.violations(minekube, files)).toEqual([]);
      // A package with internals closes them to importers, as effect's package.json does.
      const fs = yield* FileSystem.FileSystem;
      const Manifest = Schema.fromJsonString(Schema.Struct({ exports: Schema.Struct({ "./internal/*": Schema.Null }) }));
      const packages = Array.dedupe(Array.flatMap(files, (file) => Option.toArray(Option.map(Option.fromNullishOr(/^(.*)\/src\/internal\//u.exec(file)?.[1]), (dir) => dir))));
      const open = yield* Effect.filter(packages, (dir) =>
        fs.readFileString(`${root}${dir}/package.json`).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Manifest)), Effect.as(false), Effect.orElseSucceed(() => true)), { concurrency: 8 });
      expect(open).toEqual([]);
    }));

  it.effect("a docs page covers only what the graph names", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const root = new URL("../..", import.meta.url).pathname;
      const files = yield* spawner.lines(ChildProcess.make("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root }));
      const folders = minekube.nodes.website.at ?? [];
      const pages = Array.filter(files, (file) => /\.mdx?$/u.test(file) && Array.some(folders, (folder) => String.startsWith(`${folder}/`)(file)));
      const texts = yield* Effect.forEach(pages, (page) => fs.readFileString(`${root}${page}`), { concurrency: 8 });
      const covered = Array.flatMap(texts, Work.covers);
      expect(Array.filter(covered, (id) => !minekube.index.has(id))).toEqual([]);
    }));

  it.effect("AGENTS.md shows the tree the graph lays out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const agents = yield* fs.readFileString(new URL("../../AGENTS.md", import.meta.url).pathname);
      expect(agents).toContain(Report.treeMarkers.start);
      expect(Report.withTree(agents, minekube)).toBe(agents);
    }));
});
