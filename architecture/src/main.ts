/**
 * `bun run architecture`: checks Minekube's architecture against every law and prints what follows from it.
 * `--json` prints the whole graph with its summary, encoded by its Schema, for pages that draw it; `--mermaid`
 * prints the dependency graph as a Mermaid flowchart; `--next [feature or block]` prints the front of the work, read
 * from the tree (`Work`).
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Console, Effect, FileSystem, Option, Order, Path, Record, Schema, String } from "effect";
import * as Architecture from "./Architecture.ts";
import * as Laws from "./Laws.ts";
import * as Layout from "./Layout.ts";
import { minekube } from "./Minekube.ts";
import * as Model from "./Model.ts";
import { principleLaws } from "./Principles.ts";
import * as Report from "./Report.ts";
import * as Work from "./Work.ts";

const laws = Laws.all(principleLaws);

/** The root of the tree: two folders above this file. */
const root = new URL("../..", import.meta.url).pathname;

/** What `--json` prints: every node and edge by its Schema, the laws, and what follows. */
export const Document = Schema.Struct({
  laws: Schema.Array(Schema.Struct({ name: Schema.String, says: Schema.String })),
  violations: Schema.Array(Laws.Violation),
  nodes: Schema.Record(Schema.String, Model.Node),
  edges: Schema.Array(Model.Edge),
  order: Schema.Array(Schema.String),
  summary: Report.Summary,
  whatIf: Schema.Array(Report.WhatIf),
});

const byUnblocks = Order.mapInput(Order.flip(Order.Number), (decision: { readonly unblocks: number }) => decision.unblocks);

/** Every option a decision did not select, as the other answer it could take. */
const alternatives = (architecture: Architecture.Architecture): ReadonlyArray<Report.WhatIf> =>
  Array.flatMap(architecture.entries, ({ id, node }) => {
    if (node._tag !== "Decision") return [];
    const others = Array.filter(Record.keys(node.options), (option) => option !== node.selected?.option);
    return Array.map(others, (option) => Report.whatIf(architecture, id, option, laws));
  });

/** What the tree shows of the graph's work: which blocks hold code, which features have their story and pass it, which retired paths remain. */
const readTree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const at = (relative: string) => path.join(root, relative);
  const exists = (relative: string) => fs.exists(at(relative)).pipe(Effect.orElseSucceed(() => false));
  const read = (relative: string) => fs.readFileString(at(relative)).pipe(Effect.orElseSucceed(() => ""));
  const owned = Array.flatMap(minekube.entries, ({ node }) => (node._tag === "Block" ? (node.at ?? []) : []));
  // A block's folder holds code when it has a file beyond its briefs that no nested block owns.
  const holdsCode = (folder: string) =>
    Effect.gen(function* () {
      const info = yield* fs.stat(at(folder));
      if (info.type === "File") return true;
      const nested = Array.filter(owned, String.startsWith(`${folder}/`));
      const files = yield* fs.readDirectory(at(folder), { recursive: true });
      const code = yield* Effect.filter(
        Array.filter(files, (file) => !["AGENTS.md", "CLAUDE.md"].includes(path.basename(file)) && !Array.some(nested, (other) => String.startsWith(other)(`${folder}/${file}`))),
        (file) => Effect.map(fs.stat(at(`${folder}/${file}`)), (stat) => stat.type === "File"),
      );
      return code.length > 0;
    }).pipe(Effect.orElseSucceed(() => false));
  const ids = <A>(effects: ReadonlyArray<Effect.Effect<Option.Option<string>, never, A>>) =>
    Effect.map(Effect.all(effects, { concurrency: 8 }), (found) => new Set(Array.getSomes(found)));
  const when = (id: string, holds: Effect.Effect<boolean>) => Effect.map(holds, (yes) => (yes ? Option.some(id) : Option.none()));
  const built = yield* ids(Array.flatMap(minekube.entries, ({ id, node }) =>
    node._tag === "Block" && node.at !== undefined ? [when(id, Effect.map(Effect.forEach(node.at, holdsCode, { concurrency: 4 }), Array.every((yes) => yes)))] : []
  ));
  const acceptance = (id: string) => `${Layout.roots.acceptance}/${id}.test.ts`;
  const features = Array.filter(minekube.entries, ({ node }) => node._tag === "Feature");
  const specified = yield* ids(Array.map(features, ({ id }) => when(id, exists(acceptance(id)))));
  const accepted = yield* ids(Array.map(Array.filter(features, ({ id }) => specified.has(id)), ({ id }) =>
    when(id, Effect.map(read(acceptance(id)), (text) => !String.includes(".fails(")(text)))
  ));
  // Docs pages live in the website's folders; each says in its front matter which features it covers.
  const pages = yield* Effect.forEach(minekube.nodes.website.at ?? [], (folder) =>
    fs.readDirectory(at(folder), { recursive: true }).pipe(
      Effect.map(Array.filter((file) => /\.mdx?$/u.test(file))),
      Effect.map(Array.map((file) => `${folder}/${file}`)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    ), { concurrency: 4 });
  const texts = yield* Effect.forEach(Array.flatten(pages), read, { concurrency: 8 });
  const documented = new Set(Array.flatMap(texts, Work.covers));
  const waiting = new Set(Array.flatMap(minekube.entries, ({ id, node }) =>
    node._tag === "Finding" && node.evidence._tag === "Tested" && String.startsWith(`${Layout.evidence}/`)(node.evidence.file) ? [id] : []
  ));
  const lingering = yield* ids(Array.flatMap(minekube.entries, ({ id, node }) =>
    node._tag === "Retired" ? [when(id, Effect.map(Effect.forEach(node.where, exists, { concurrency: 4 }), Array.some((yes) => yes)))] : []
  ));
  return { built, specified, accepted, documented, lingering, waiting } satisfies Work.Tree;
});

const program = Effect.gen(function* () {
  yield* Architecture.validate(minekube);
  const violations = Laws.violations(minekube, laws);
  const summary = Report.summary(minekube);
  if (Array.contains(process.argv, "--mermaid")) return yield* Console.log(Report.mermaid(minekube));
  const nextAt = process.argv.indexOf("--next");
  if (nextAt >= 0) {
    const target = Option.fromNullishOr(process.argv[nextAt + 1]);
    if (Option.isSome(target) && !minekube.index.has(target.value)) return yield* Console.error(`No node ${target.value}`);
    const tree = yield* readTree;
    const steps = Work.next(minekube, tree, target);
    const blocks = Array.filter(minekube.entries, ({ node }) => node._tag === "Block").length;
    const features = Record.size(Record.filter(minekube.nodes, (node) => node._tag === "Feature"));
    yield* Console.log(`Built: ${tree.built.size} of ${blocks} blocks; accepted: ${tree.accepted.size} of ${features} features; documented: ${Array.filter(Array.fromIterable(tree.accepted), (id) => tree.documented.has(id)).length}`);
    yield* Console.log(Option.match(target, { onNone: () => `\nNext (${steps.length}):`, onSome: (id) => `\nNext for ${id} (${steps.length}):` }));
    for (const { kind, id, title, unblocks } of steps) {
      const old = Array.findFirst(minekube.entries, (entry) => entry.id === id).pipe(
        Option.flatMap(({ node }) => (kind === "accept" && node._tag === "Feature" ? Option.fromNullishOr(node.formerly) : Option.none())),
      );
      const formerly = Option.match(old, { onNone: () => "", onSome: (paths) => `, from ${Array.join(paths, ", ")}` });
      yield* Console.log(`  ${String.padEnd(6)(kind)} ${id}: ${title}${unblocks > 0 ? `, unblocks ${unblocks}` : ""}${formerly}`);
    }
    return;
  }
  if (Array.contains(process.argv, "--scaffold")) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Each block's folder, with its brief in AGENTS.md above whatever was written there by hand, and the CLAUDE.md that imports it.
    const folders = Report.scaffold(minekube);
    yield* Effect.forEach(folders, ({ folder, brief }) =>
      Effect.gen(function* () {
        const dir = path.join(root, folder);
        yield* fs.makeDirectory(dir, { recursive: true });
        const agentsPath = path.join(dir, "AGENTS.md");
        const exists = yield* fs.exists(agentsPath);
        const existing = exists ? yield* Effect.asSome(fs.readFileString(agentsPath)) : Option.none<string>();
        yield* fs.writeFileString(agentsPath, Report.agentsFile(existing, brief));
        yield* fs.writeFileString(path.join(dir, "CLAUDE.md"), Report.claudeFile);
      }), { concurrency: 8, discard: true });
    const agents = path.join(root, "AGENTS.md");
    const current = yield* fs.readFileString(agents);
    yield* fs.writeFileString(agents, Report.withTree(current, minekube));
    yield* fs.writeFileString(path.join(root, Report.catalogPath), Report.catalog(minekube));
    return yield* Console.log(`Wrote the tree in AGENTS.md, the briefs of ${folders.length} folders and ${Report.catalogPath}`);
  }
  if (Array.contains(process.argv, "--json")) {
    const json = yield* Schema.encodeEffect(Schema.fromJsonString(Document))({
      laws: Array.map(laws, ({ name, says }) => ({ name, says })),
      violations,
      nodes: minekube.nodes,
      edges: minekube.edges,
      order: Array.map(Report.buildOrder(minekube), (entry) => entry.id),
      summary,
      whatIf: alternatives(minekube),
    });
    return yield* Console.log(json);
  }
  const counts = Array.join(Array.map(Record.toEntries(summary.counts), ([tag, count]) => `${count} ${tag}`), ", ");
  yield* Console.log(`Nodes: ${counts}; edges: ${minekube.edges.length}`);
  yield* Console.log(`Laws: ${laws.length}, violations: ${violations.length}`);
  for (const violation of violations) yield* Console.log(`  ✗ ${violation.law}: ${violation.subject}: ${violation.detail}`);
  yield* Console.log(`\nBuildable now, in order (${summary.buildable.length}):\n  ${Array.join(summary.buildable, " → ")}`);
  yield* Console.log(`\nWaiting on a decision (${summary.waiting.length}):`);
  for (const { id, on } of summary.waiting) yield* Console.log(`  ${id}: ${Array.join(on, ", ")}`);
  yield* Console.log("\nDecisions that unblock the most:");
  const ranked = Array.sort(Array.filter(summary.decisions, (decision) => decision.status !== "decided"), byUnblocks);
  for (const { id, status, unblocks } of ranked) yield* Console.log(`  ${id} (${status}): unblocks ${unblocks}`);
  const possible = summary.counts["Possibility"] ?? 0;
  yield* Console.log(`\nPossibilities: ${possible}, possible on what is decided: ${possible - summary.possibilities.length}; waiting (${summary.possibilities.length}):`);
  for (const { id, on } of summary.possibilities) yield* Console.log(`  ${id}: ${Array.join(on, ", ")}`);
  const breaking = Array.filter(alternatives(minekube), (whatIf) => whatIf.breaks.length > 0);
  yield* Console.log("\nOther answers that would break a law:");
  for (const { decision, option, breaks } of breaking) {
    yield* Console.log(`  ${decision} = ${option}: ${Array.join(Array.map(breaks, (violation) => `${violation.law} (${violation.subject})`), ", ")}`);
  }
});

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)));
