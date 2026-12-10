/**
 * What is left to do, from the graph and the state of the tree alone: nothing is ticked off by hand. A block is built
 * when its folder holds code, a feature is accepted when its acceptance no longer `.fails`, and a retired concept is
 * gone when its paths are. The front of the work is what can start now, ranked by how much it unblocks.
 */
import { Array, Graph, Option, Order } from "effect";
import { dual } from "effect/Function";
import { type Architecture, closure } from "./Architecture.ts";

/** What the tree shows, as `main` reads it. */
export interface Tree {
  /** Blocks whose folders hold code. */
  readonly built: ReadonlySet<string>;
  /** Features whose acceptance file exists. */
  readonly storied: ReadonlySet<string>;
  /** Features whose acceptance passes: it exists and no longer `.fails`. */
  readonly accepted: ReadonlySet<string>;
  /** Retired concepts with a path still in the tree. */
  readonly lingering: ReadonlySet<string>;
}

/**
 * One step at the front: write a feature's story first (its acceptance, `.fails` until it works), build a block whose
 * blocks are built, make a feature's acceptance pass once its blocks are built, or delete what a retired concept left.
 */
export interface Step {
  readonly kind: "story" | "build" | "accept" | "delete";
  readonly id: string;
  readonly title: string;
  /** How many blocks and features not yet done need it, directly or through others. */
  readonly unblocks: number;
}

/** Stories first, outside in; then by how much a step unblocks. */
const byUnblocks = Order.combine(
  Order.mapInput(Order.Boolean, (step: Step) => step.kind !== "story"),
  Order.mapInput(Order.flip(Order.Number), (step: Step) => step.unblocks),
);

/** Everything that needs `id`, directly or through others, itself excluded. */
const dependents = (architecture: Architecture, id: string): ReadonlyArray<string> => {
  const start = architecture.index.get(id);
  if (start === undefined) return [];
  const found = Graph.values(Graph.dfs(architecture.dependencies, { start: [start], direction: "incoming" }));
  return Array.filter(Array.map(Array.fromIterable(found), (entry) => entry.id), (other) => other !== id);
};

/** The front of the work, for the whole architecture or for what `target` (a feature or a block) needs. */
export const next: {
  (tree: Tree, target: Option.Option<string>): (architecture: Architecture) => ReadonlyArray<Step>;
  (architecture: Architecture, tree: Tree, target: Option.Option<string>): ReadonlyArray<Step>;
} = dual(3, (architecture: Architecture, tree: Tree, target: Option.Option<string>): ReadonlyArray<Step> => {
  const scope = Option.match(target, {
    onNone: () => architecture.entries,
    onSome: (id) => closure(architecture, id),
  });
  const done = (id: string): boolean => {
    const node = architecture.nodes[id];
    if (node?._tag === "Block") return tree.built.has(id);
    if (node?._tag === "Feature") return tree.accepted.has(id);
    return true;
  };
  const unblocks = (id: string) => Array.filter(dependents(architecture, id), (other) => !done(other)).length;
  const blocksOf = (id: string) => Array.filter(closure(architecture, id), (entry) => entry.id !== id && entry.node._tag === "Block");
  const steps = Array.flatMap(scope, ({ id, node }): ReadonlyArray<Step> => {
    if (node._tag === "Block") {
      const ready = Array.every(blocksOf(id), (entry) => tree.built.has(entry.id));
      return !tree.built.has(id) && ready ? [{ kind: "build", id, title: node.title, unblocks: unblocks(id) }] : [];
    }
    if (node._tag !== "Feature" || tree.accepted.has(id)) return [];
    // The story comes first, so the work on a feature starts from what its user sees; it is asked for where a target
    // names the feature, or once the feature's blocks are built.
    const ready = Array.every(blocksOf(id), (entry) => tree.built.has(entry.id));
    if (!tree.storied.has(id)) return ready || Option.contains(target, id) ? [{ kind: "story", id, title: node.title, unblocks: unblocks(id) }] : [];
    return ready ? [{ kind: "accept", id, title: node.title, unblocks: unblocks(id) }] : [];
  });
  const deletions = Array.flatMap(architecture.entries, ({ id, node }): ReadonlyArray<Step> =>
    node._tag === "Retired" && tree.lingering.has(id) ? [{ kind: "delete", id, title: node.title, unblocks: 0 }] : []
  );
  return [...Array.sort(steps, byUnblocks), ...deletions];
});
