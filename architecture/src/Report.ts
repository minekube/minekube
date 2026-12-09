/**
 * What follows from an architecture: the order to build it in, what each part waits for, and what can be built now.
 */
import { Array, Graph, Option, Order, Record } from "effect";
import { dual } from "effect/Function";
import { type Architecture, closure, type Entry, type Kind, layerOf } from "./Architecture.ts";

/** Primitives and blocks, each after everything it needs. */
export const buildOrder = (architecture: Architecture): ReadonlyArray<Entry> =>
  Array.reverse(Array.filter(Array.fromIterable(Graph.values(Graph.topo(architecture.dependencies))), (entry) => entry.node.kind === "block" || entry.node.kind === "primitive"));

/** The unsettled decisions (proposed or open) that govern `id` or anything it needs. */
export const blockers: {
  (id: string): (architecture: Architecture) => ReadonlyArray<string>;
  (architecture: Architecture, id: string): ReadonlyArray<string>;
} = dual(2, (architecture: Architecture, id: string): ReadonlyArray<string> => {
  const needed = new Set([id, ...Array.map(closure(architecture, id), (entry) => entry.id)]);
  const unsettled = (decision: string) =>
    Option.match(Option.fromNullishOr(architecture.nodes[decision]), { onNone: () => false, onSome: (node) => node.kind === "decision" && node.status !== "decided" });
  const governing = Array.filter(architecture.edges, (edge) => edge.relation === "governs" && needed.has(edge.to));
  return Array.sort(Array.dedupe(Array.filter(Array.map(governing, (edge) => edge.from), unsettled)), Order.String);
});

export interface Waiting {
  readonly id: string;
  readonly on: ReadonlyArray<string>;
}

export interface Summary {
  readonly counts: Readonly<Record<string, number>>;
  readonly buildable: ReadonlyArray<string>;
  readonly waiting: ReadonlyArray<Waiting>;
  readonly features: ReadonlyArray<Waiting & { readonly ready: boolean }>;
  readonly decisions: ReadonlyArray<{ readonly id: string; readonly status: string; readonly unblocks: number }>;
}

/** Everything a reader wants first: counts, what can be built now in order, what waits on which decision. */
export const summary = (architecture: Architecture): Summary => {
  const kinds: ReadonlyArray<Kind> = ["principle", "decision", "primitive", "block", "feature", "retired"];
  const counts = Record.fromEntries(Array.map(kinds, (kind) => [kind, Array.filter(architecture.entries, (entry) => entry.node.kind === kind).length] as const));
  const order = buildOrder(architecture);
  const buildable = Array.map(Array.filter(order, (entry) => blockers(architecture, entry.id).length === 0), (entry) => entry.id);
  const waiting = Array.flatMap(order, (entry): Array<Waiting> => {
    const on = blockers(architecture, entry.id);
    return on.length === 0 ? [] : [{ id: entry.id, on }];
  });
  const features = Array.map(Array.filter(architecture.entries, (entry) => entry.node.kind === "feature"), (entry) => {
    const on = blockers(architecture, entry.id);
    return { id: entry.id, ready: on.length === 0, on };
  });
  const decisions = Array.flatMap(architecture.entries, ({ id, node }) => {
    if (node.kind !== "decision") return [];
    const unblocks = Array.filter([...waiting, ...features], (item) => Array.contains(item.on, id)).length;
    return [{ id, status: node.status, unblocks }];
  });
  return { counts, buildable, waiting, features, decisions };
};

/** The layer of each primitive and block, for drawing. */
export const layers = (architecture: Architecture): ReadonlyArray<{ readonly id: string; readonly layer: number }> =>
  Array.flatMap(architecture.entries, ({ id, node }) => Option.toArray(Option.map(layerOf(node), (layer) => ({ id, layer }))));
