/**
 * `bun run architecture`: checks Minekube's architecture against every law and prints what follows from it.
 * `--json` prints the whole graph with its summary, for pages that draw it.
 */
import { Array, Console, Effect, Order, Record, Schema } from "effect";
import * as Laws from "./Laws.ts";
import { minekube } from "./minekube.ts";
import { principleLaws } from "./principles.ts";
import * as Report from "./Report.ts";

const laws = Laws.all(principleLaws);

const Document = Schema.fromJsonString(Schema.Unknown);

const byUnblocks = Order.mapInput(Order.flip(Order.Number), (decision: { readonly unblocks: number }) => decision.unblocks);

const program = Effect.gen(function* () {
  const violations = Laws.violations(minekube, laws);
  const summary = Report.summary(minekube);
  if (Array.contains(process.argv, "--json")) {
    const json = yield* Schema.encodeEffect(Document)({
      laws: Array.map(laws, ({ name, says }) => ({ name, says })),
      violations,
      nodes: minekube.nodes,
      edges: minekube.edges,
      order: Array.map(Report.buildOrder(minekube), (entry) => entry.id),
      summary,
    });
    yield* Console.log(json);
    return;
  }
  const counts = Array.join(Array.map(Record.toEntries(summary.counts), ([kind, count]) => `${count} ${kind}`), ", ");
  yield* Console.log(`Nodes: ${counts}; edges: ${minekube.edges.length}`);
  yield* Console.log(`Laws: ${laws.length}, violations: ${violations.length}`);
  for (const violation of violations) yield* Console.log(`  ✗ ${violation.law}: ${violation.subject}: ${violation.detail}`);
  yield* Console.log(`\nBuildable now, in order (${summary.buildable.length}):\n  ${Array.join(summary.buildable, " → ")}`);
  yield* Console.log(`\nWaiting on a decision (${summary.waiting.length}):`);
  for (const { id, on } of summary.waiting) yield* Console.log(`  ${id}: ${Array.join(on, ", ")}`);
  yield* Console.log("\nDecisions that unblock the most:");
  const ranked = Array.sort(Array.filter(summary.decisions, (decision) => decision.status !== "decided"), byUnblocks);
  for (const { id, status, unblocks } of ranked) yield* Console.log(`  ${id} (${status}): unblocks ${unblocks}`);
});

Effect.runFork(program);
