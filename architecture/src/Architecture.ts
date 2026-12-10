/**
 * Minekube's architecture as a typed graph. Nodes and edges are the Schemas of `Model`; `make` takes a spec whose
 * references the type checker follows: it refuses an id that names no node, a feature left unrealized, a decision
 * that governs nothing, a selection of an option the decision lacks, and a block that uses one of a higher layer.
 * What types cannot express (no cycles, every feature grounded, nothing unused, no settled contradiction) `Laws`
 * checks on the built graph, with Effect's `Graph`.
 */
import { Array, Effect, Graph, Option, Record, Schema } from "effect";
import { dual } from "effect/Function";
import * as Model from "./Model.ts";

export type Nodes = Readonly<Record<string, Model.Node>>;

/** The ids of `N`'s nodes tagged `T`. */
export type IdsOf<N extends Nodes, T extends Model.Tag> = { [I in keyof N]: N[I] extends { readonly _tag: T } ? I : never }[keyof N] & string;

/** What can be used: primitives and blocks. */
export type Usable<N extends Nodes> = IdsOf<N, "Primitive" | "Block">;

type LayerOf<X> = X extends { readonly _tag: "Primitive" } ? 0 : X extends { readonly _tag: "Block"; readonly layer: infer L } ? L : never;
type AtMost = { 0: 0; 1: 0 | 1; 2: 0 | 1 | 2; 3: 0 | 1 | 2 | 3; 4: Model.Layer };

/** What block `I` may use: any primitive or block of its own layer or below. */
export type UsableBy<N extends Nodes, I extends keyof N> = {
  [J in Usable<N>]: LayerOf<N[J]> extends AtMost[LayerOf<N[I]> & Model.Layer] ? J : never;
}[Usable<N>];

/** The option ids of decision `D`. */
export type OptionOf<N extends Nodes, D extends keyof N> = N[D] extends { readonly options: infer O } ? keyof O & string : never;

/** `N`, with each decision's selection required to name one of its own options. */
export type Selections<N extends Nodes> = {
  readonly [K in keyof N]: N[K] extends { readonly _tag: "Decision"; readonly selected: { readonly option: infer S } }
    ? S extends OptionOf<N, K> ? N[K] : Omit<N[K], "selected"> & { readonly selected: Model.Selection & { readonly option: OptionOf<N, K> } }
    : N[K];
};

/** Principles and decisions: what can be contradicted. */
export type Ruling<N extends Nodes> = IdsOf<N, "Principle" | "Decision">;

/** One option of one decision that contradicts a ruling, typed so the option belongs to the decision. */
export type Conflict<N extends Nodes> = {
  [D in IdsOf<N, "Decision">]: { readonly decision: D; readonly option: OptionOf<N, D>; readonly against: Ruling<N>; readonly because: string };
}[IdsOf<N, "Decision">];

export interface Spec<N extends Nodes> {
  /** The commit of the old tree that blocks of `Old` origin come back from. */
  readonly oldTree: string;
  readonly nodes: N & Selections<N>;
  /** What each block needs. Only downward or within its layer: the checker refuses the rest. */
  readonly uses: { readonly [I in IdsOf<N, "Block">]?: ReadonlyArray<UsableBy<N, I>> };
  /** What makes each feature real. Every feature, with at least one block or primitive. */
  readonly realizes: { readonly [I in IdsOf<N, "Feature">]: Array.NonEmptyReadonlyArray<Usable<N>> };
  /** What each milestone includes: features, or earlier milestones. Every milestone, with at least one. */
  readonly includes: { readonly [I in IdsOf<N, "Milestone">]: Array.NonEmptyReadonlyArray<IdsOf<N, "Feature" | "Milestone">> };
  /** What a feature's acceptance drives it through, as its user would; its acceptance is written once these are built. */
  readonly acceptedThrough?: { readonly [I in IdsOf<N, "Feature">]?: Array.NonEmptyReadonlyArray<IdsOf<N, "Block">> };
  /** What each decision shapes. Every decision governs at least one node. */
  readonly governs: { readonly [I in IdsOf<N, "Decision">]: Array.NonEmptyReadonlyArray<Exclude<keyof N & string, IdsOf<N, "Decision" | "Retired">>> };
  /** What an option requires once selected, by decision and option. */
  readonly triggers: { readonly [D in IdsOf<N, "Decision">]?: { readonly [O in OptionOf<N, D>]?: Array.NonEmptyReadonlyArray<Usable<N>> } };
  /** What carries each retired concept now. Every one, so nothing is lost. */
  readonly becomes: { readonly [I in IdsOf<N, "Retired">]: Array.NonEmptyReadonlyArray<Usable<N> | IdsOf<N, "Feature">> };
  /** Options that contradict a ruling. A settled selection of one against a settled ruling breaks `Laws.consistent`. */
  readonly conflicts: ReadonlyArray<Conflict<N>>;
  /** What each finding is a reason for. Every finding, so none is kept for its own sake. */
  readonly supports: { readonly [I in IdsOf<N, "Finding">]: Array.NonEmptyReadonlyArray<IdsOf<N, "Principle" | "Decision" | "Primitive" | "Block" | "Feature">> };
  /** What opens each possibility. Every one, so none floats free. */
  readonly enabledBy: { readonly [I in IdsOf<N, "Possibility">]: Array.NonEmptyReadonlyArray<IdsOf<N, "Decision" | "Primitive" | "Block" | "Feature">> };
}

/** A checked spec, built: its nodes by id, its edges, and Effect graphs over them. */
export interface Architecture<N extends Nodes = Nodes> {
  /** The commit of the old tree that blocks of `Old` origin come back from. */
  readonly oldTree: string;
  readonly nodes: N;
  readonly entries: ReadonlyArray<Model.Entry>;
  readonly edges: ReadonlyArray<Model.Edge>;
  /** Milestones, features, blocks and primitives, an edge from each to what it needs (`Includes`, `Realizes`, `AcceptedThrough` and `Uses`). */
  readonly dependencies: Graph.DirectedGraph<Model.Entry, Model.Relation>;
  /** Every node and every edge. */
  readonly whole: Graph.DirectedGraph<Model.Entry, Model.Relation>;
  /** A node's index in both graphs. */
  readonly index: ReadonlyMap<string, Graph.NodeIndex>;
}

type Table = Readonly<Record<string, ReadonlyArray<string> | undefined>>;

const pairs = (table: Table, relation: Model.Relation): Array<Model.Edge> =>
  Array.flatMap(Record.toEntries(table), ([from, targets]) => Array.map(targets ?? [], (to): Model.Edge => ({ from, to, relation })));

const triggered = (table: Readonly<Record<string, Table | undefined>>): Array<Model.Edge> =>
  Array.flatMap(Record.toEntries(table), ([from, options]) =>
    Array.flatMap(Record.toEntries(options ?? {}), ([option, targets]) =>
      Array.map(targets ?? [], (to): Model.Edge => ({ from, to, relation: { _tag: "Triggers", option } }))
    )
  );

const dependency = (relation: Model.Relation) =>
  relation._tag === "Uses" || relation._tag === "Realizes" || relation._tag === "AcceptedThrough" || relation._tag === "Includes";

/** Builds the graphs of any nodes and edges. */
const fromParts = <N extends Nodes>(oldTree: string, nodes: N, edges: ReadonlyArray<Model.Edge>): Architecture<N> => {
  const entries = Array.map(Record.toEntries<string, Model.Node>(nodes), ([id, node]): Model.Entry => ({ id, node }));
  const index = new Map<string, Graph.NodeIndex>();
  const build = (keep: (relation: Model.Relation) => boolean) =>
    Graph.directed<Model.Entry, Model.Relation>((mutable) => {
      for (const entry of entries) index.set(entry.id, Graph.addNode(mutable, entry));
      for (const edge of edges) {
        const from = index.get(edge.from);
        const to = index.get(edge.to);
        if (keep(edge.relation) && from !== undefined && to !== undefined) Graph.addEdge(mutable, from, to, edge.relation);
      }
    });
  // Both graphs add every node in the same order, so one index serves both.
  const dependencies = build(dependency);
  const whole = build(() => true);
  return { oldTree, nodes, entries, edges, dependencies, whole, index };
};

/** Builds the graph of a spec the checker accepted. */
export const make = <const N extends Nodes>(spec: Spec<N>): Architecture<N> =>
  fromParts<N>(spec.oldTree, spec.nodes, [
    ...pairs(spec.uses, Model.Uses.make({})),
    ...pairs(spec.realizes, Model.Realizes.make({})),
    ...pairs(spec.acceptedThrough ?? {}, Model.AcceptedThrough.make({})),
    ...pairs(spec.includes, Model.Includes.make({})),
    ...pairs(spec.governs, Model.Governs.make({})),
    ...triggered(spec.triggers),
    ...pairs(spec.becomes, Model.Becomes.make({})),
    ...Array.map(spec.conflicts, ({ decision, option, against, because }): Model.Edge => ({
      from: decision,
      to: against,
      relation: Model.Conflicts.make({ option, because }),
    })),
    ...pairs(spec.supports, Model.Supports.make({})),
    ...pairs(spec.enabledBy, Model.EnabledBy.make({})),
  ]);

/** Checks every node and edge against its Schema at runtime, as data from outside would be. */
export const validate = (architecture: Architecture): Effect.Effect<void, Schema.SchemaError> =>
  Effect.asVoid(Effect.all([
    Schema.decodeEffect(Schema.Array(Model.Entry))(architecture.entries),
    Schema.decodeEffect(Schema.Array(Model.Edge))(architecture.edges),
  ], { concurrency: 1 }));

/** The whole graph as data: `Graph.toSnapshot`, encoded by its Schema. */
export const snapshot = (architecture: Architecture): Effect.Effect<unknown, Schema.SchemaError> =>
  Schema.encodeUnknownEffect(Model.Snapshot)(Graph.toSnapshot(architecture.whole));

/** The layer of a primitive (0) or block; none for other nodes. */
export const layerOf = (node: Model.Node): Option.Option<Model.Layer> => {
  if (node._tag === "Primitive") return Option.some(0);
  if (node._tag === "Block") return Option.some(node.layer);
  return Option.none();
};

/** Whether a ruling is settled: every principle, and decisions with a settled selection. */
export const settled = (node: Model.Node): boolean => node._tag === "Principle" || (node._tag === "Decision" && Model.status(node) === "decided");

/** Everything `id` needs, itself included, along `Uses`, `Realizes`, `AcceptedThrough` and `Includes`. */
export const closure: {
  (id: string): (architecture: Architecture) => ReadonlyArray<Model.Entry>;
  (architecture: Architecture, id: string): ReadonlyArray<Model.Entry>;
} = dual(2, (architecture: Architecture, id: string): ReadonlyArray<Model.Entry> => {
  const start = architecture.index.get(id);
  if (start === undefined) return [];
  return Array.fromIterable(Graph.values(Graph.dfs(architecture.dependencies, { start: [start], direction: "outgoing" })));
});

/**
 * The architecture as it would be with `option` selected for `decision`, as a proposal: what-if analysis. Nodes and
 * edges stay; only the selection changes, so `Laws` and `Report` show what the other answer would mean.
 */
export const select: {
  (decision: string, option: string): (architecture: Architecture) => Architecture;
  (architecture: Architecture, decision: string, option: string): Architecture;
} = dual(3, (architecture: Architecture, decision: string, option: string): Architecture => {
  const nodes = Record.map(architecture.nodes, (node, id): Model.Node =>
    id === decision && node._tag === "Decision" ? { ...node, selected: { option, why: "what if", settled: false } } : node
  );
  return fromParts(architecture.oldTree, nodes, architecture.edges);
});
