/**
 * Minekube's architecture as a typed graph: every principle, decision, building block, feature and retired concept
 * is a node, every relation between them an edge, and the type checker refuses a graph that names a node it lacks,
 * leaves a feature unrealized, a decision without what it governs, or lets a block use one of a higher layer.
 * What the types cannot express (no cycles, every feature grounded in primitives, nothing unused, no settled
 * contradiction) `Laws` checks on the built graph, with Effect's `Graph`.
 */
import { Array, Graph, Option, Record } from "effect";
import { dual } from "effect/Function";

/** How far down a block sits: 0 the primitives every deployment speaks, 4 one deployment's own code. */
export type Layer = 0 | 1 | 2 | 3 | 4;
export type BlockLayer = Exclude<Layer, 0>;

/** Where a block's code runs. `jvm` is Kotlin or Java, `graaljs` JavaScript inside a server's JVM. */
export type Place = "jvm" | "graaljs" | "rust" | "bun" | "workers" | "browser";

/** Where a block comes from: written new, or taken from the old tree (`OldTree`), as it is or reworked. */
export type Origin =
  | { readonly from: "new" }
  | { readonly from: "old"; readonly change: "keep" | "rework"; readonly paths: Array.NonEmptyReadonlyArray<string> };

/** A rule every decision is checked against. Settled by definition; `Laws` may hold it to an executable law. */
export interface Principle {
  readonly kind: "principle";
  readonly title: string;
  readonly statement: string;
  readonly source: string;
}

/** A layer-0 building block: what two deployments need to talk, and nothing more. It uses nothing. */
export interface Primitive {
  readonly kind: "primitive";
  readonly title: string;
  readonly what: string;
}

/** A building block of layers 1 to 4: code with a place to run and an origin. */
export interface Block {
  readonly kind: "block";
  readonly layer: BlockLayer;
  readonly title: string;
  readonly what: string;
  readonly runs: Array.NonEmptyReadonlyArray<Place>;
  readonly origin: Origin;
  /** A rule someone chose (who may use what), as opposed to a mechanism. */
  readonly policy?: true;
}

/** What someone can do: a player, a developer or an operator. */
export interface Feature {
  readonly kind: "feature";
  readonly title: string;
  readonly story: string;
  /** Works on primitives and runtimes alone, with no service of layer 3. */
  readonly core?: true;
  /** An operator's capability: an API, the CLI and the config surface all offer it. */
  readonly operator?: true;
}

export interface Alternative {
  readonly option: string;
  readonly rejected: string;
}

/** A question and its answer: `decided` settles it, `proposed` awaits the user, `open` has no answer yet. */
export type Decision =
  | {
    readonly kind: "decision";
    readonly status: "decided" | "proposed";
    readonly question: string;
    readonly chosen: string;
    readonly why: string;
    readonly alternatives: Array.NonEmptyReadonlyArray<Alternative>;
    readonly source: string;
  }
  | {
    readonly kind: "decision";
    readonly status: "open";
    readonly question: string;
    readonly options: Array.NonEmptyReadonlyArray<string>;
    readonly source: string;
  };

/** A concept of the old tree that does not come back as such; `becomes` says what carries it now. */
export interface Retired {
  readonly kind: "retired";
  readonly title: string;
  readonly where: Array.NonEmptyReadonlyArray<string>;
}

export type Node = Principle | Primitive | Block | Feature | Decision | Retired;
export type Kind = Node["kind"];
export type Nodes = Readonly<Record<string, Node>>;

/** The ids of `N`'s nodes of kind `K`. */
export type IdsOf<N extends Nodes, K extends Kind> = { [I in keyof N]: N[I] extends { readonly kind: K } ? I : never }[keyof N] & string;

/** What can be used: primitives and blocks. */
export type Usable<N extends Nodes> = IdsOf<N, "primitive" | "block">;

type LayerOf<X> = X extends Primitive ? 0 : X extends Block ? X["layer"] : never;
type AtMost = { 0: 0; 1: 0 | 1; 2: 0 | 1 | 2; 3: 0 | 1 | 2 | 3; 4: Layer };

/** What block `I` may use: any primitive or block of its own layer or below. */
export type UsableBy<N extends Nodes, I extends keyof N> = {
  [J in Usable<N>]: LayerOf<N[J]> extends AtMost[LayerOf<N[I]>] ? J : never;
}[Usable<N>];

/** Principles and decisions: what can contradict another. */
export type Ruling<N extends Nodes> = IdsOf<N, "principle" | "decision">;

export interface Spec<N extends Nodes> {
  readonly nodes: N;
  /** What each block needs. Only downward or within its layer: the checker refuses the rest. */
  readonly uses: { readonly [I in IdsOf<N, "block">]?: ReadonlyArray<UsableBy<N, I>> };
  /** What makes each feature real. Every feature, with at least one block or primitive. */
  readonly realizes: { readonly [I in IdsOf<N, "feature">]: Array.NonEmptyReadonlyArray<Usable<N>> };
  /** What each decision settles. Every decision governs at least one node. */
  readonly governs: { readonly [I in IdsOf<N, "decision">]: Array.NonEmptyReadonlyArray<Exclude<keyof N & string, IdsOf<N, "decision" | "retired">>> };
  /** What carries each retired concept now. Every one, so nothing is lost. */
  readonly becomes: { readonly [I in IdsOf<N, "retired">]: Array.NonEmptyReadonlyArray<Usable<N> | IdsOf<N, "feature">> };
  /** Rulings that cannot both hold. Two settled ones together break `Laws.consistent`. */
  readonly conflicts: ReadonlyArray<{ readonly between: readonly [Ruling<N>, Ruling<N>]; readonly because: string }>;
}

export type Relation = "uses" | "realizes" | "governs" | "becomes" | "conflicts";

export interface Entry {
  readonly id: string;
  readonly node: Node;
}

export interface Edge {
  readonly from: string;
  readonly to: string;
  readonly relation: Relation;
  readonly because?: string;
}

/** A checked spec, built: its nodes by id, its edges, and Effect graphs over them. */
export interface Architecture<N extends Nodes = Nodes> {
  readonly nodes: N;
  readonly entries: ReadonlyArray<Entry>;
  readonly edges: ReadonlyArray<Edge>;
  /** Features, blocks and primitives, an edge from each to what it needs (`realizes` and `uses`). */
  readonly dependencies: Graph.DirectedGraph<Entry, Relation>;
  /** Every node and every edge. */
  readonly whole: Graph.DirectedGraph<Entry, Relation>;
  /** A node's index in both graphs. */
  readonly index: ReadonlyMap<string, Graph.NodeIndex>;
}

const pairs = (relation: Relation, table: Readonly<Record<string, ReadonlyArray<string> | undefined>>): Array<Edge> =>
  Array.flatMap(Record.toEntries(table), ([from, targets]) => Array.map(targets ?? [], (to): Edge => ({ from, to, relation })));

/** Builds the graph of a spec the checker accepted. */
export const make = <const N extends Nodes>(spec: Spec<N>): Architecture<N> => {
  const entries = Array.map(Record.toEntries<string, Node>(spec.nodes), ([id, node]): Entry => ({ id, node }));
  const edges: ReadonlyArray<Edge> = [
    ...pairs("uses", spec.uses),
    ...pairs("realizes", spec.realizes),
    ...pairs("governs", spec.governs),
    ...pairs("becomes", spec.becomes),
    ...Array.map(spec.conflicts, ({ between: [from, to], because }): Edge => ({ from, to, relation: "conflicts", because })),
  ];
  const index = new Map<string, Graph.NodeIndex>();
  const build = (relations: ReadonlyArray<Relation>) =>
    Graph.directed<Entry, Relation>((mutable) => {
      for (const entry of entries) index.set(entry.id, Graph.addNode(mutable, entry));
      for (const edge of edges) {
        const from = index.get(edge.from);
        const to = index.get(edge.to);
        if (Array.contains(relations, edge.relation) && from !== undefined && to !== undefined) Graph.addEdge(mutable, from, to, edge.relation);
      }
    });
  // Both graphs add every node in the same order, so one index serves both.
  const dependencies = build(["uses", "realizes"]);
  const whole = build(["uses", "realizes", "governs", "becomes", "conflicts"]);
  return { nodes: spec.nodes, entries, edges, dependencies, whole, index };
};

/** The node of `id`, if the architecture has one. */
export const node: {
  (id: string): (architecture: Architecture) => Option.Option<Node>;
  (architecture: Architecture, id: string): Option.Option<Node>;
} = dual(2, (architecture: Architecture, id: string): Option.Option<Node> => Option.fromNullishOr(architecture.nodes[id]));

/** The layer of a primitive (0) or block; none for other kinds. */
export const layerOf = (node: Node): Option.Option<Layer> => {
  if (node.kind === "primitive") return Option.some(0);
  if (node.kind === "block") return Option.some(node.layer);
  return Option.none();
};

/** Whether a ruling is settled: every principle, and decisions marked `decided`. */
export const settled = (node: Node): boolean => node.kind === "principle" || (node.kind === "decision" && node.status === "decided");

/** Everything `id` needs, itself included, along `uses` and `realizes`. */
export const closure: {
  (id: string): (architecture: Architecture) => ReadonlyArray<Entry>;
  (architecture: Architecture, id: string): ReadonlyArray<Entry>;
} = dual(2, (architecture: Architecture, id: string): ReadonlyArray<Entry> => {
  const start = architecture.index.get(id);
  if (start === undefined) return [];
  return Array.fromIterable(Graph.values(Graph.dfs(architecture.dependencies, { start: [start], direction: "outgoing" })));
});
