/**
 * What is left to do, from the graph and the state of the tree alone: nothing is ticked off by hand. A block is built
 * when its folder holds code, a feature is accepted when its acceptance (`acceptance/<id>.test.ts`) no longer
 * `.fails`, it is documented when a docs page names it in its front matter (`covers: [id, …]`), a learning test has
 * moved once the block that relies on it is built, and a retired concept is gone when its paths are. The front of the
 * work is what can start now: decisions the work in scope still waits on, then acceptances, then by how much a step
 * unblocks. For a milestone the scope is what it includes and what that needs, so only that is built, and every
 * decision shaping it is settled before it ships.
 */
import { Array, Graph, Option, Order, String } from "effect";
import { dual } from "effect/Function";
import { type Architecture, closure, settled } from "./Architecture.ts";

/** What the tree shows, as `main` reads it. */
export interface Tree {
  /** Blocks whose folders hold code. */
  readonly built: ReadonlySet<string>;
  /** Features whose acceptance file exists. */
  readonly specified: ReadonlySet<string>;
  /** Features whose acceptance passes: it exists and no longer `.fails`. */
  readonly accepted: ReadonlySet<string>;
  /** Ids a docs page names in its front matter's `covers`. */
  readonly documented: ReadonlySet<string>;
  /** Retired concepts with a path still in the tree. */
  readonly lingering: ReadonlySet<string>;
  /** Findings whose learning test still waits in `architecture/evidence`. */
  readonly waiting: ReadonlySet<string>;
}

/**
 * One step at the front: write a feature's acceptance first (`.fails` until it works), build a block whose blocks are
 * built, make an acceptance pass once the feature's blocks are built, move a learning test beside the built block that
 * relies on it, document an accepted feature, delete what a retired concept left, or settle a decision that what is in
 * scope still waits on.
 */
export interface Step {
  readonly kind: "decide" | "accept" | "build" | "pass" | "document" | "move" | "delete";
  readonly id: string;
  readonly title: string;
  /** How many blocks and features not yet done need it, directly or through others. */
  readonly unblocks: number;
}

/**
 * The ids a docs page covers, from its front matter's `covers: [a, b]`: a page says which features (or other nodes) it
 * explains, so a feature is done only once it is documented.
 */
export const covers = (page: string): ReadonlyArray<string> => {
  const frontMatter = /^---\n([\s\S]*?)\n---/u.exec(page)?.[1] ?? "";
  const list = /^covers:\s*\[([^\]]*)\]/mu.exec(frontMatter)?.[1] ?? "";
  return Array.filter(Array.map(String.split(list, ","), String.trim), String.isNonEmpty);
};

const rank = (step: Step): number => (step.kind === "decide" ? 0 : step.kind === "accept" ? 1 : 2);

/** Decisions first, then acceptances, outside in; then by how much a step unblocks. */
const byUnblocks = Order.combine(
  Order.mapInput(Order.Number, rank),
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
    // A feature's acceptance is written as soon as what it drives the feature through is built, before the rest: the
    // work then goes outside in, in the order dependencies allow.
    const ready = Array.every(blocksOf(id), (entry) => tree.built.has(entry.id));
    const drivers = Array.filter(architecture.edges, (edge) => edge.from === id && edge.relation._tag === "AcceptedThrough");
    const drivable = drivers.length === 0 ? ready : Array.every(drivers, (edge) => tree.built.has(edge.to));
    if (!tree.specified.has(id)) return drivable ? [{ kind: "accept", id, title: node.title, unblocks: unblocks(id) }] : [];
    return ready ? [{ kind: "pass", id, title: node.title, unblocks: unblocks(id) }] : [];
  });
  // A decision is next when it is not settled and governs something in scope that is not done.
  const inScope = new Set(Array.map(scope, (entry) => entry.id));
  const decisions = Array.flatMap(architecture.entries, ({ id, node }): ReadonlyArray<Step> => {
    if (node._tag !== "Decision" || settled(node)) return [];
    const waiting = Array.filter(architecture.edges, (edge) => edge.from === id && edge.relation._tag === "Governs" && inScope.has(edge.to) && !done(edge.to));
    return waiting.length === 0 ? [] : [{ kind: "decide", id, title: node.question, unblocks: waiting.length }];
  });
  const supported = (id: string) => Array.filter(architecture.edges, (edge) => edge.from === id && edge.relation._tag === "Supports" && tree.built.has(edge.to));
  const chores = Array.flatMap(architecture.entries, ({ id, node }): ReadonlyArray<Step> => {
    if (node._tag === "Retired" && tree.lingering.has(id)) return [{ kind: "delete", id, title: node.title, unblocks: 0 }];
    if (node._tag === "Feature" && tree.accepted.has(id) && !tree.documented.has(id) && Array.some(scope, (entry) => entry.id === id)) {
      return [{ kind: "document", id, title: node.title, unblocks: 0 }];
    }
    if (node._tag === "Finding" && tree.waiting.has(id) && supported(id).length > 0) {
      return [{ kind: "move", id, title: `${node.claim} → test/ of ${Array.join(Array.map(supported(id), (edge) => edge.to), ", ")}`, unblocks: 0 }];
    }
    return [];
  });
  return [...Array.sort([...decisions, ...steps], byUnblocks), ...chores];
});
