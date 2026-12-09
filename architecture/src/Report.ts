/**
 * What follows from an architecture: the order to build it in, what each part waits for, what can be built now,
 * what another answer to a decision would change, and a Mermaid drawing.
 */
import { Array, Graph, Option, Order, Record, Schema } from "effect";
import { dual } from "effect/Function";
import { type Architecture, closure, layerOf, select } from "./Architecture.ts";
import * as Laws from "./Laws.ts";
import * as Model from "./Model.ts";

/** Primitives and blocks, each after everything it needs. */
export const buildOrder = (architecture: Architecture): ReadonlyArray<Model.Entry> =>
  Array.reverse(Array.filter(Array.fromIterable(Graph.values(Graph.topo(architecture.dependencies))), (entry) => entry.node._tag === "Block" || entry.node._tag === "Primitive"));

const unsettled = (architecture: Architecture, id: string) =>
  Option.match(Option.fromNullishOr(architecture.nodes[id]), { onNone: () => false, onSome: (node) => node._tag === "Decision" && Model.status(node) !== "decided" });

/** The unsettled decisions (proposed or open) that govern `id` or anything it needs. */
export const blockers: {
  (id: string): (architecture: Architecture) => ReadonlyArray<string>;
  (architecture: Architecture, id: string): ReadonlyArray<string>;
} = dual(2, (architecture: Architecture, id: string): ReadonlyArray<string> => {
  const needed = new Set([id, ...Array.map(closure(architecture, id), (entry) => entry.id)]);
  const governing = Array.filter(architecture.edges, (edge) => edge.relation._tag === "Governs" && needed.has(edge.to));
  return Array.sort(Array.dedupe(Array.filter(Array.map(governing, (edge) => edge.from), (decision) => unsettled(architecture, decision))), Order.String);
});

/** A node, and the unsettled decisions it waits on. */
export const Waiting = Schema.Struct({ id: Schema.String, on: Schema.Array(Schema.String) });
export type Waiting = typeof Waiting.Type;

export const Summary = Schema.Struct({
  counts: Schema.Record(Schema.String, Schema.Int),
  buildable: Schema.Array(Schema.String),
  waiting: Schema.Array(Waiting),
  features: Schema.Array(Schema.Struct({ ...Waiting.fields, ready: Schema.Boolean })),
  decisions: Schema.Array(Schema.Struct({ id: Schema.String, status: Model.Status, unblocks: Schema.Int })),
});
export type Summary = typeof Summary.Type;

const tags: ReadonlyArray<Model.Tag> = ["Principle", "Decision", "Primitive", "Block", "Feature", "Retired"];

/** Everything a reader wants first: counts, what can be built now in order, what waits on which decision. */
export const summary = (architecture: Architecture): Summary => {
  const counts = Record.fromEntries(Array.map(tags, (tag) => [tag, Array.filter(architecture.entries, (entry) => entry.node._tag === tag).length] as const));
  const order = buildOrder(architecture);
  const buildable = Array.map(Array.filter(order, (entry) => blockers(architecture, entry.id).length === 0), (entry) => entry.id);
  const waiting = Array.flatMap(order, (entry): Array<Waiting> => {
    const on = blockers(architecture, entry.id);
    return on.length === 0 ? [] : [{ id: entry.id, on }];
  });
  const features = Array.map(Array.filter(architecture.entries, (entry) => entry.node._tag === "Feature"), (entry) => {
    const on = blockers(architecture, entry.id);
    return { id: entry.id, ready: on.length === 0, on };
  });
  const decisions = Array.flatMap(architecture.entries, ({ id, node }) => {
    if (node._tag !== "Decision") return [];
    const unblocks = Array.filter([...waiting, ...features], (item) => Array.contains(item.on, id)).length;
    return [{ id, status: Model.status(node), unblocks }];
  });
  return { counts, buildable, waiting, features, decisions };
};

/** What another answer to a decision would change. */
export const WhatIf = Schema.Struct({
  decision: Schema.String,
  option: Schema.String,
  /** Nodes the option requires that the current selection does not. */
  adds: Schema.Array(Schema.String),
  /** Nodes the current selection requires that the option does not. */
  drops: Schema.Array(Schema.String),
  /** Laws the architecture would break, as it stands, with the option selected. */
  breaks: Schema.Array(Laws.Violation),
});
export type WhatIf = typeof WhatIf.Type;

/** What selecting `option` for `decision` would change: required nodes, and the laws it would break. */
export const whatIf: {
  (decision: string, option: string, laws: ReadonlyArray<Laws.Law>): (architecture: Architecture) => WhatIf;
  (architecture: Architecture, decision: string, option: string, laws: ReadonlyArray<Laws.Law>): WhatIf;
} = dual(4, (architecture: Architecture, decision: string, option: string, laws: ReadonlyArray<Laws.Law>): WhatIf => {
  const other = select(architecture, decision, option);
  const now = Laws.required(architecture);
  const then = Laws.required(other);
  const before = new Set(Array.map(Laws.violations(architecture, laws), (violation) => `${violation.law}:${violation.subject}`));
  return {
    decision,
    option,
    adds: Array.sort(Array.filter(Array.fromIterable(then), (id) => !now.has(id)), Order.String),
    drops: Array.sort(Array.filter(Array.fromIterable(now), (id) => !then.has(id)), Order.String),
    breaks: Array.filter(Laws.violations(other, laws), (violation) => !before.has(`${violation.law}:${violation.subject}`)),
  };
});

/** The dependency graph as Mermaid: features as stadiums, blocks as rectangles, primitives as hexagons. */
export const mermaid = (architecture: Architecture): string =>
  Graph.toMermaid(Graph.mutate(architecture.dependencies, (mutable) => {
    Graph.filterNodes(mutable, (entry) => entry.node._tag === "Feature" || Option.isSome(layerOf(entry.node)));
  }), {
    direction: "BT",
    nodeLabel: (entry) => Option.match(layerOf(entry.node), { onNone: () => entry.id, onSome: (layer) => `${entry.id} (${layer})` }),
    edgeLabel: (relation) => relation._tag,
    nodeShape: (entry) => {
      switch (entry.node._tag) {
        case "Feature":
          return "stadium";
        case "Primitive":
          return "hexagon";
        default:
          return "rectangle";
      }
    },
  });
