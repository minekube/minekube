/**
 * The laws an architecture must satisfy beyond what its types say. Each law is a pure function from the built graph
 * to its violations; `check` runs them all, with the principles' own laws, and fails with every violation at once.
 */
import { Array, Effect, Graph, Option, Record, Schema, String } from "effect";
import { dual } from "effect/Function";
import { type Architecture, closure, type IdsOf, layerOf, type Nodes, settled } from "./Architecture.ts";
import type * as Model from "./Model.ts";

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

const nodeOf = (architecture: Architecture, id: string): Option.Option<Model.Node> => Option.fromNullishOr(architecture.nodes[id]);

const usable = (node: Model.Node) => node._tag === "Block" || node._tag === "Primitive";

type Tagged<T extends Model.Relation["_tag"]> = Model.Edge & { readonly relation: Extract<Model.Relation, { readonly _tag: T }> };

const edgesTagged = <T extends Model.Relation["_tag"]>(architecture: Architecture, tag: T): Array<Tagged<T>> =>
  Array.filter(architecture.edges, (edge): edge is Tagged<T> => edge.relation._tag === tag);

/** The option a decision selected, if any. */
const selectedOption = (architecture: Architecture, id: string): Option.Option<string> =>
  Option.flatMap(nodeOf(architecture, id), (node) => (node._tag === "Decision" && node.selected !== undefined ? Option.some(node.selected.option) : Option.none()));

/** Nodes that options require, for the options selected now. */
export const required = (architecture: Architecture): ReadonlySet<string> =>
  new Set(Array.map(
    Array.filter(edgesTagged(architecture, "Triggers"), (edge) => Option.contains(selectedOption(architecture, edge.from), edge.relation.option)),
    (edge) => edge.to,
  ));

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
    Array.flatMap(edgesTagged(architecture, "Uses"), (edge) => {
      const from = Option.flatMap(nodeOf(architecture, edge.from), layerOf);
      const to = Option.flatMap(nodeOf(architecture, edge.to), layerOf);
      if (Option.isSome(from) && Option.isSome(to) && to.value <= from.value) return [];
      return [violation("layered", `${edge.from} → ${edge.to}`, "uses a block of a higher layer, or something that is not a block")];
    }),
};

/** Whether an entry is a primitive or a runtime: something that runs on its own. */
const foundation = (entry: Model.Entry) => Option.match(layerOf(entry.node), { onNone: () => false, onSome: (layer) => layer <= 1 });

/** Every feature rests, through what realizes it, on a primitive or a runtime. */
export const grounded: Law = {
  name: "grounded",
  says: "Every feature rests on a primitive or a runtime (layer 0 or 1).",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, (entry) =>
      entry.node._tag === "Feature" && !Array.some(closure(architecture, entry.id), foundation) ? [violation("grounded", entry.id, "reaches no primitive and no runtime")] : []
    ),
};

/** Every block and primitive serves a feature or a selected option: nothing exists for its own sake. */
export const minimal: Law = {
  name: "minimal",
  says: "Every block and primitive serves a feature, or an option that is selected.",
  violations: (architecture) => {
    const roots = [
      ...Array.map(Array.filter(architecture.entries, (entry) => entry.node._tag === "Feature"), (entry) => entry.id),
      ...required(architecture),
    ];
    const served = new Set(Array.flatMap(roots, (root) => Array.map(closure(architecture, root), (needed) => needed.id)));
    return Array.flatMap(architecture.entries, (entry) => (usable(entry.node) && !served.has(entry.id) ? [violation("minimal", entry.id, "nothing needs it")] : []));
  },
};

/** Every block and primitive is shaped by a decision or required by a selected option: nothing exists without a reason. */
export const accountable: Law = {
  name: "accountable",
  says: "Every block and primitive is governed by a decision, or required by a selected option.",
  violations: (architecture) => {
    const reasoned = new Set([...Array.map(edgesTagged(architecture, "Governs"), (edge) => edge.to), ...required(architecture)]);
    return Array.flatMap(architecture.entries, (entry) => (usable(entry.node) && !reasoned.has(entry.id) ? [violation("accountable", entry.id, "no decision accounts for it")] : []));
  },
};

/** A selection has alternatives it was chosen over, and names one of the decision's own options. */
export const justified: Law = {
  name: "justified",
  says: "A selected option was chosen over at least one alternative, and belongs to its decision.",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) => {
      if (node._tag !== "Decision" || node.selected === undefined) return [];
      const options = Record.keys(node.options);
      if (!Array.contains(options, node.selected.option)) return [violation("justified", id, `selects ${node.selected.option}, which is not one of its options`)];
      return options.length < 2 ? [violation("justified", id, "has no alternative to its selection")] : [];
    }),
};

/** No settled selection contradicts a settled ruling. */
export const consistent: Law = {
  name: "consistent",
  says: "No settled decision selects an option that contradicts a settled ruling.",
  violations: (architecture) =>
    Array.flatMap(edgesTagged(architecture, "Conflicts"), (edge) => {
      const active = Option.contains(selectedOption(architecture, edge.from), edge.relation.option);
      const both = Array.every([edge.from, edge.to], (id) => Option.match(nodeOf(architecture, id), { onNone: () => false, onSome: settled }));
      return active && both ? [violation("consistent", `${edge.from}.${edge.relation.option} ⟂ ${edge.to}`, edge.relation.because)] : [];
    }),
};

/** Whether one path holds the other, or they are the same. */
const overlaps = (a: string, b: string) => a === b || String.startsWith(`${a}/`)(b) || String.startsWith(`${b}/`)(a);

/** A block taken from the old tree as it is keeps nothing the architecture retired. */
export const superseded: Law = {
  name: "superseded",
  says: "No block keeps, unchanged, a path the architecture retired.",
  violations: (architecture) => {
    const retired = Array.flatMap(architecture.entries, (entry) => (entry.node._tag === "Retired" ? Array.map(entry.node.where, (path) => ({ id: entry.id, path })) : []));
    return Array.flatMap(architecture.entries, (entry) => {
      const { node } = entry;
      if (node._tag !== "Block" || node.origin._tag !== "Old" || node.origin.change !== "keep") return [];
      return Array.flatMap(node.origin.paths, (kept) =>
        Array.map(
          Array.filter(retired, ({ path }) => overlaps(kept, path)),
          ({ id, path }) => violation("superseded", entry.id, `keeps ${kept} unchanged, which holds ${path}, retired as ${id}`),
        )
      );
    });
  },
};

/** The folders each layer's blocks may live in. */
export const folders: Readonly<Record<Model.Layer, ReadonlyArray<string>>> = {
  0: [],
  1: ["crates", "runtimes", "packages"],
  2: ["packages"],
  3: ["services", "packages"],
  4: ["stacks", "examples"],
};

/** The folders only code of one place may live in: Rust in crates, Kotlin and Java in runtimes. */
const only: ReadonlyArray<readonly [string, Model.Place]> = [["crates", "rust"], ["runtimes", "jvm"]];

/** Whether `path` is `folder` or inside it. */
const within = (path: string, folder: string) => path === folder || String.startsWith(`${folder}/`)(path);

/** A block of ours has a place in the tree, in a folder of its layer and its language; an external package has none. */
export const placed: Law = {
  name: "placed",
  says: "A block of ours lives in a folder of its layer, Rust only in crates and the JVM only in runtimes; an external package has no place.",
  violations: (architecture) =>
    Array.flatMap(architecture.entries, ({ id, node }) => {
      if (node._tag !== "Block") return [];
      if (node.origin._tag === "External") return node.at === undefined ? [] : [violation("placed", id, "an external package has no place in the tree")];
      if (node.at === undefined) return [violation("placed", id, "has no place in the tree")];
      return Array.flatMap(node.at, (path) => {
        if (!Array.some(folders[node.layer], (folder) => within(path, folder))) {
          return [violation("placed", id, `lives at ${path}, outside ${Array.join(folders[node.layer], ", ")}`)];
        }
        const wrong = Array.filter(only, ([folder, place]) => within(path, folder) && !Array.contains(node.runs, place));
        return Array.map(wrong, ([folder, place]) => violation("placed", id, `lives in ${folder}, which holds ${place} code only`));
      });
    }),
};

/** No two blocks share a place; one inside another's is a module of it, of its layer or below. */
export const distinct: Law = {
  name: "distinct",
  says: "No two blocks share a place; a block inside another's folder is a module of it, of its layer or below.",
  violations: (architecture) => {
    const places = Array.flatMap(architecture.entries, ({ id, node }) =>
      node._tag === "Block" && node.at !== undefined ? Array.map(node.at, (path) => ({ id, path, layer: node.layer })) : []
    );
    return Array.flatMap(places, (outer) =>
      Array.flatMap(places, (inner) => {
        if (outer.id === inner.id) return [];
        if (outer.path === inner.path) return outer.id < inner.id ? [violation("distinct", `${outer.id}, ${inner.id}`, `both live at ${outer.path}`)] : [];
        if (!within(inner.path, outer.path) || inner.layer <= outer.layer) return [];
        return [violation("distinct", inner.id, `a layer-${inner.layer} module inside ${outer.id}, of layer ${outer.layer}`)];
      })
    );
  },
};

/** A module may use only what its package may: its package, the package's other modules, or what the package needs. */
export const contained: Law = {
  name: "contained",
  says: "A module of a package uses only primitives, its package, what its package needs, and the modules of those.",
  violations: (architecture) => {
    const places = Array.flatMap(architecture.entries, ({ id, node }) => (node._tag === "Block" && node.at !== undefined ? Array.map(node.at, (path) => ({ id, path })) : []));
    const owners = (id: string) => Array.filter(places, (outer) => outer.id !== id && Array.some(places, (inner) => inner.id === id && within(inner.path, outer.path)));
    return Array.flatMap(architecture.entries, ({ id }) =>
      Array.flatMap(owners(id), (outer) => {
        // The package, what it needs, and the modules of each of those; primitives are concepts every module may name.
        const packages = [outer.id, ...Array.map(closure(architecture, outer.id), (entry) => entry.id)];
        const folders = Array.filter(places, (place) => Array.contains(packages, place.id));
        const modules = Array.filter(places, (place) => Array.some(folders, (owner) => within(place.path, owner.path)));
        const primitives = Array.filter(architecture.entries, (entry) => entry.node._tag === "Primitive");
        const allowed = new Set([...packages, ...Array.map(modules, (place) => place.id), ...Array.map(primitives, (entry) => entry.id)]);
        const uses = Array.filter(architecture.edges, (edge) => edge.from === id && edge.relation._tag === "Uses");
        return Array.flatMap(uses, (edge) => (allowed.has(edge.to) ? [] : [violation("contained", id, `a module of ${outer.id} uses ${edge.to}, which ${outer.id} does not`)]));
      })
    );
  },
};

/** A possibility rests on what is decided: no decision that opens one is still open or only proposed. */
export const possible: Law = {
  name: "possible",
  says: "A possibility is opened only by decided decisions, not by open or proposed ones.",
  violations: (architecture) =>
    Array.flatMap(edgesTagged(architecture, "EnabledBy"), (edge) =>
      Option.match(nodeOf(architecture, edge.to), {
        onNone: () => [],
        onSome: (node) => (node._tag === "Decision" && !settled(node) ? [violation("possible", edge.from, `rests on ${edge.to}, which is not decided`)] : []),
      })
    ),
};

/** The structural laws every architecture is held to. */
export const structural: ReadonlyArray<Law> = [acyclic, layered, grounded, minimal, accountable, justified, consistent, superseded, placed, distinct, contained, possible];

/**
 * Each principle of an architecture with its executable law, or `"review"` where only a review can hold it. Every
 * principle is named, so a new one cannot go unconsidered.
 */
export type PrincipleLaws<N extends Nodes> = Readonly<Record<IdsOf<N, "Principle">, Law | "review">>;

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
