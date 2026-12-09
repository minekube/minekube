/**
 * The laws an architecture must satisfy beyond what its types say. Each law is a pure function from the built graph
 * to its violations; `check` runs them all, with the principles' own laws, and fails with every violation at once.
 */
import { Array, Effect, Graph, Option, Record, Schema, String } from "effect";
import { dual } from "effect/Function";
import { type Architecture, closure, type Edge, type Entry, type IdsOf, layerOf, type Nodes, settled } from "./Architecture.ts";

export const Violation = Schema.Struct({ law: Schema.String, subject: Schema.String, detail: Schema.String });
export type Violation = typeof Violation.Type;

/** The architecture breaks at least one law. */
export class Unlawful extends Schema.TaggedError<Unlawful, { readonly brand: unique symbol }>()("Unlawful", { violations: Schema.Array(Violation) }) {}

/** A law: what it says, and the violations of an architecture. */
export interface Law {
  readonly name: string;
  readonly says: string;
  readonly violations: (architecture: Architecture) => ReadonlyArray<Violation>;
}

const violation = (law: string, subject: string, detail: string): Violation => ({ law, subject, detail });

/** Whether `id` names a node of one of `kinds`. */
const isKind = (architecture: Architecture, id: string, kinds: ReadonlyArray<string>) =>
  Option.match(Option.fromNullishOr(architecture.nodes[id]), { onNone: () => false, onSome: (node) => Array.contains(kinds, node.kind) });

/** Nothing needs itself, directly or through others. */
export const acyclic: Law = {
  name: "acyclic",
  says: "No block needs itself, directly or through others.",
  violations: (architecture) => {
    if (Graph.isAcyclic(architecture.dependencies)) return [];
    const cycles = Array.filter(Graph.stronglyConnectedComponents(architecture.dependencies), (component) => component.length > 1);
    return Array.map(cycles, (component) => {
      const ids = Array.flatMap(component, (index) => Option.toArray(Option.map(Graph.getNode(architecture.dependencies, index), (entry) => entry.id)));
      return violation("acyclic", Array.join(ids, " → "), "these blocks need each other in a cycle");
    });
  },
};

/** A block needs only blocks of its own layer or below. */
export const layered: Law = {
  name: "layered",
  says: "A block uses only primitives and blocks of its own layer or below.",
  violations: (architecture) =>
    Array.flatMap(Array.filter(architecture.edges, (edge) => edge.relation === "uses"), (edge: Edge) => {
      const layer = (id: string) => Option.flatMap(Option.fromNullishOr(architecture.nodes[id]), layerOf);
      const from = layer(edge.from);
      const to = layer(edge.to);
      if (Option.isSome(from) && Option.isSome(to) && to.value <= from.value) return [];
      return [violation("layered", `${edge.from} → ${edge.to}`, "uses a block of a higher layer, or something that is not a block")];
    }),
};

/** Whether `entry` is a primitive or a runtime: something that runs on its own. */
const foundation = (entry: Entry) => Option.match(layerOf(entry.node), { onNone: () => false, onSome: (layer) => layer <= 1 });

/** Every feature rests, through what realizes it, on a primitive or a runtime. */
export const grounded: Law = {
  name: "grounded",
  says: "Every feature rests on a primitive or a runtime (layer 0 or 1).",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, (entry) =>
      entry.node.kind === "feature" && !Array.some(closure(architecture, entry.id), foundation)
        ? [violation("grounded", entry.id, "reaches no primitive and no runtime")]
        : []
    ),
};

/** Every block and primitive serves at least one feature: nothing exists for its own sake. */
export const minimal: Law = {
  name: "minimal",
  says: "Every block and primitive serves at least one feature.",
  violations: (architecture) => {
    const features = Array.filter(architecture.entries, (entry) => entry.node.kind === "feature");
    const served = new Set(Array.flatMap(features, (feature) => Array.map(closure(architecture, feature.id), (needed) => needed.id)));
    return Array.flatMap(architecture.entries, (entry) =>
      isKind(architecture, entry.id, ["block", "primitive"]) && !served.has(entry.id) ? [violation("minimal", entry.id, "no feature needs it")] : []
    );
  },
};

/** Every block and primitive is governed by at least one decision: nothing exists without a reason. */
export const accountable: Law = {
  name: "accountable",
  says: "Every block and primitive is governed by at least one decision.",
  violations: (architecture) => {
    const governed = new Set(Array.map(Array.filter(architecture.edges, (edge) => edge.relation === "governs"), (edge) => edge.to));
    return Array.flatMap(architecture.entries, (entry) =>
      isKind(architecture, entry.id, ["block", "primitive"]) && !governed.has(entry.id) ? [violation("accountable", entry.id, "no decision governs it")] : []
    );
  },
};

/** No two settled rulings contradict each other. */
export const consistent: Law = {
  name: "consistent",
  says: "No two settled rulings (principles, decided decisions) contradict each other.",
  violations: (architecture) =>
    Array.flatMap(Array.filter(architecture.edges, (edge) => edge.relation === "conflicts"), (edge: Edge) => {
      const isSettled = (id: string) => Option.match(Option.fromNullishOr(architecture.nodes[id]), { onNone: () => false, onSome: settled });
      return isSettled(edge.from) && isSettled(edge.to) ? [violation("consistent", `${edge.from} ⟂ ${edge.to}`, edge.because ?? "they contradict each other")] : [];
    }),
};

/** Whether one path holds the other, or they are the same. */
const overlaps = (a: string, b: string) => a === b || String.startsWith(`${a}/`)(b) || String.startsWith(`${b}/`)(a);

/** A block taken from the old tree as it is keeps nothing the architecture retired. */
export const superseded: Law = {
  name: "superseded",
  says: "No block keeps, unchanged, a path the architecture retired.",
  violations: (architecture) => {
    const retired = Array.flatMap(architecture.entries, (entry) => (entry.node.kind === "retired" ? Array.map(entry.node.where, (path) => ({ id: entry.id, path })) : []));
    return Array.flatMap(architecture.entries, (entry) => {
      const { node } = entry;
      if (node.kind !== "block" || node.origin.from !== "old" || node.origin.change !== "keep") return [];
      return Array.flatMap(node.origin.paths, (kept) =>
        Array.map(
          Array.filter(retired, ({ path }) => overlaps(kept, path)),
          ({ id, path }) => violation("superseded", entry.id, `keeps ${kept} unchanged, which holds ${path}, retired as ${id}`),
        )
      );
    });
  },
};

/** The structural laws every architecture is held to. */
export const structural: ReadonlyArray<Law> = [acyclic, layered, grounded, minimal, accountable, consistent, superseded];

/**
 * Each principle of an architecture with its executable law, or `"review"` where only a review can hold it. Every
 * principle is named, so a new one cannot go unconsidered.
 */
export type PrincipleLaws<N extends Nodes> = Readonly<Record<IdsOf<N, "principle">, Law | "review">>;

/** Every law of an architecture: the structural ones, then its principles' own. */
export const all = <N extends Nodes>(principles: PrincipleLaws<N>): ReadonlyArray<Law> => [
  ...structural,
  ...Array.flatMap(Record.values(principles), (law): Array<Law> => (law === "review" ? [] : [law])),
];

/** Every violation of `laws` in `architecture`. */
export const violations: {
  (laws: ReadonlyArray<Law>): (architecture: Architecture) => ReadonlyArray<Violation>;
  (architecture: Architecture, laws: ReadonlyArray<Law>): ReadonlyArray<Violation>;
} = dual(2, (architecture: Architecture, laws: ReadonlyArray<Law>): ReadonlyArray<Violation> => Array.flatMap(laws, (law) => law.violations(architecture)));

/** Succeeds when `architecture` satisfies every law; else fails with all violations. */
export const check: {
  (laws: ReadonlyArray<Law>): (architecture: Architecture) => Effect.Effect<void, Unlawful>;
  (architecture: Architecture, laws: ReadonlyArray<Law>): Effect.Effect<void, Unlawful>;
} = dual(2, (architecture: Architecture, laws: ReadonlyArray<Law>): Effect.Effect<void, Unlawful> => {
  const found = violations(architecture, laws);
  return Array.isReadonlyArrayNonEmpty(found) ? Effect.fail(Unlawful.make({ violations: found })) : Effect.void;
});
