/**
 * Listing. `listObjects` walks the model backwards from the subject: the reverse index says which tuples name it,
 * and each relation those tuples grant leads to the relations made of it (`computed`, a userset, a `through`). That
 * finds candidates, never an answer: every candidate is checked against the owning shard, so a revoked grant the index
 * still holds is dropped and only a grant the index has not received yet is missing. `listSubjects` walks forwards
 * from the object, reading the owners, so it is as fresh as a check.
 *
 * Both refuse (`LimitExceeded`) rather than answer from part of the data: past `maxDepth`, `maxReads` or `maxResults`.
 */
import { Array, Effect, Option, Order } from "effect";
import { type Base, type ReadError, check, evaluation, readAll, spend } from "./Check.ts";
import { LimitExceeded } from "./Errors.ts";
import type { Rewrite } from "./Model.ts";
import { type ObjectRef, type SubjectRef, formatObject, formatSubject, wildcard } from "./Ref.ts";
import type { IndexEntry, ReverseIndex } from "./ReverseIndex.ts";

interface Node {
  readonly object: ObjectRef;
  readonly relation: string;
}

const nodeKey = (node: Node): string => `${formatObject(node.object)}#${node.relation}`;

const byText = Order.mapInput(Order.String, (text: string) => text);

/** Entries of the index that name `subject`, and the call's contextual tuples that do. */
const naming = (base: Base, index: ReverseIndex["Service"], subject: SubjectRef, narrow: { readonly objectType?: string; readonly relation?: string }): Effect.Effect<ReadonlyArray<Node>, ReadError> =>
  Effect.gen(function* () {
    yield* spend(base);
    const stored: ReadonlyArray<IndexEntry> = yield* index.lookup({ subject, ...narrow, limit: base.limits.maxResults + 1 });
    if (stored.length > base.limits.maxResults) return yield* LimitExceeded.make({ bound: "results", max: base.limits.maxResults });
    const wanted = formatSubject(subject);
    const contextual = Array.filter(
      base.contextual,
      (tuple) =>
        formatSubject(tuple.subject) === wanted &&
        (narrow.objectType === undefined || tuple.object.type === narrow.objectType) &&
        (narrow.relation === undefined || tuple.relation === narrow.relation),
    );
    return [...Array.map(stored, (entry): Node => ({ object: entry.object, relation: entry.relation })), ...Array.map(contextual, (tuple): Node => ({ object: tuple.object, relation: tuple.relation }))];
  });

/** What a node leads to: the relations made of it, the tuples that name its userset, the objects that name it as parent. */
const leadsTo = (base: Base, index: ReverseIndex["Service"], node: Node): Effect.Effect<ReadonlyArray<Node>, ReadError> =>
  Effect.gen(function* () {
    const sameObject = Array.map(base.model.computedBy(node.object.type, node.relation), (dependent): Node => ({ object: node.object, relation: dependent.relation }));
    const usersets = yield* naming(base, index, { type: node.object.type, id: node.object.id, relation: node.relation }, {});
    const parented = yield* Effect.forEach(
      base.model.throughBy(node.object.type, node.relation),
      (dependent) =>
        Effect.map(
          naming(base, index, { type: node.object.type, id: node.object.id }, { objectType: dependent.type, ...(dependent.via === undefined ? {} : { relation: dependent.via }) }),
          Array.map((named): Node => ({ object: named.object, relation: dependent.relation })),
        ),
      { concurrency: base.limits.concurrency },
    );
    return [...sameObject, ...usersets, ...Array.flatten(parented)];
  });

/** The objects of `type` on which `subject` has `relation`, sorted, each confirmed by a check. */
export const listObjects = ({ base, index }: { readonly base: Base; readonly index: ReverseIndex["Service"] }) => (subject: SubjectRef, type: string, relation: string): Effect.Effect<ReadonlyArray<ObjectRef>, ReadError> =>
  Effect.gen(function* () {
    const visited = new Map<string, Node>();
    const seeds = yield* Effect.all(
      [
        naming(base, index, subject, {}),
        subject.relation === undefined ? naming(base, index, { type: subject.type, id: wildcard }, {}) : Effect.succeed([]),
      ],
      { concurrency: base.limits.concurrency },
    );
    const own: ReadonlyArray<Node> = subject.relation === undefined ? [] : [{ object: { type: subject.type, id: subject.id }, relation: subject.relation }];
    const unvisited = (nodes: ReadonlyArray<Node>): ReadonlyArray<Node> =>
      Array.filter(nodes, (node) => {
        if (visited.has(nodeKey(node))) return false;
        visited.set(nodeKey(node), node);
        return true;
      });
    let frontier = unvisited([...own, ...Array.flatten(seeds)]);
    let depth = 1;
    while (frontier.length > 0) {
      if (depth > base.limits.maxDepth) return yield* LimitExceeded.make({ bound: "depth", max: base.limits.maxDepth });
      const next = yield* Effect.forEach(frontier, (node) => leadsTo(base, index, node), { concurrency: base.limits.concurrency });
      frontier = unvisited(Array.flatten(next));
      depth += 1;
    }
    const candidates = Array.filter([...visited.values()], (node) => node.object.type === type && node.relation === relation);
    const call = evaluation(base)(subject);
    const checked = yield* Effect.forEach(
      candidates,
      (node) => Effect.map(check(call)(node.object, relation), (allowed) => (allowed ? Option.some(node.object) : Option.none())),
      { concurrency: base.limits.concurrency },
    );
    const found = Array.getSomes(checked);
    if (found.length > base.limits.maxResults) return yield* LimitExceeded.make({ bound: "results", max: base.limits.maxResults });
    return Array.sort(found, Order.mapInput(byText, formatObject));
  });

/** Ids that have a relation: `*` among them if everyone of the type does. `exact` is false behind an intersection or an exclusion. */
interface Expansion {
  readonly ids: ReadonlyArray<string>;
  readonly exact: boolean;
  readonly pure: boolean;
}

interface Walk extends Base {
  readonly type: string;
  readonly memo: Map<string, Expansion>;
}

const none: Expansion = { ids: [], exact: true, pure: true };

const merge = (parts: ReadonlyArray<Expansion>): Expansion => ({
  ids: Array.dedupe(Array.flatMap(parts, (part) => part.ids)),
  exact: Array.every(parts, (part) => part.exact),
  pure: Array.every(parts, (part) => part.pure),
});

const intersect = (left: Expansion, right: Expansion): Expansion => {
  const bothAll = Array.contains(left.ids, wildcard) && Array.contains(right.ids, wildcard);
  const ids = Array.contains(left.ids, wildcard)
    ? right.ids
    : Array.contains(right.ids, wildcard)
      ? left.ids
      : Array.intersection(left.ids, right.ids);
  return { ids: bothAll ? Array.dedupe([wildcard, ...ids]) : ids, exact: false, pure: left.pure && right.pure };
};

const expandNode = (
  walk: Walk,
  node: Rewrite,
  object: ObjectRef,
  relation: string,
  depth: number,
  path: ReadonlyArray<string>,
): Effect.Effect<Expansion, ReadError> => {
  const concurrency = walk.limits.concurrency;
  switch (node._tag) {
    case "Direct":
      return Effect.gen(function* () {
        const tuples = yield* readAll(walk)({ object, relation });
        const direct = Array.filter(tuples, (tuple) => tuple.subject.relation === undefined && tuple.subject.type === walk.type);
        const usersets = yield* Effect.forEach(
          Array.filter(tuples, (tuple) => tuple.subject.relation !== undefined),
          (tuple) => expandRelation(walk, { type: tuple.subject.type, id: tuple.subject.id }, tuple.subject.relation ?? "", depth + 1, path),
          { concurrency },
        );
        return merge([{ ids: Array.map(direct, (tuple) => tuple.subject.id), exact: true, pure: true }, ...usersets]);
      });
    case "Computed":
      return expandRelation(walk, object, node.relation, depth + 1, path);
    case "Through":
      return Effect.gen(function* () {
        const parents = yield* readAll(walk)({ object, relation: node.via, usersets: false });
        const found = yield* Effect.forEach(
          Array.filter(parents, (tuple) => tuple.subject.id !== wildcard),
          (tuple) => expandRelation(walk, { type: tuple.subject.type, id: tuple.subject.id }, node.relation, depth + 1, path),
          { concurrency },
        );
        return merge(found);
      });
    case "Union":
      return Effect.map(Effect.forEach(node.of, (child) => expandNode(walk, child, object, relation, depth, path), { concurrency }), merge);
    case "Intersection":
      return Effect.map(Effect.forEach(node.of, (child) => expandNode(walk, child, object, relation, depth, path), { concurrency }), (parts) => {
        const [first, ...rest] = parts;
        return first === undefined ? none : { ...Array.reduce(rest, first, intersect), exact: false };
      });
    case "Exclusion":
      // The subtracted side is left to the check that follows: it can only remove ids.
      return Effect.map(expandNode(walk, node.base, object, relation, depth, path), (base) => ({ ...base, exact: false }));
  }
};

const expandRelation = (walk: Walk, object: ObjectRef, relation: string, depth: number, path: ReadonlyArray<string>): Effect.Effect<Expansion, ReadError> => {
  const here = `${formatObject(object)}#${relation}`;
  if (Array.contains(path, here)) return Effect.succeed({ ...none, pure: false });
  const known = walk.memo.get(here);
  if (known !== undefined) return Effect.succeed(known);
  if (depth > walk.limits.maxDepth) return Effect.fail(LimitExceeded.make({ bound: "depth", max: walk.limits.maxDepth }));
  return Option.match(walk.model.relation(object.type, relation), {
    onNone: () => Effect.succeed(none),
    onSome: ({ rewrite }) =>
      Effect.tap(expandNode(walk, rewrite, object, relation, depth, [...path, here]), (expansion) =>
        Effect.sync(() => {
          if (expansion.pure) walk.memo.set(here, expansion);
        })),
  });
};

/**
 * The subjects of `type` that have `relation` on `object`, sorted by id; id `*` if everyone of the type does
 * (through unions of tuples and usersets; behind an intersection or an exclusion a public grant is not listed). Each is
 * confirmed by a check when the relation is made with an intersection or an exclusion.
 */
export const listSubjects = (base: Base) => (object: ObjectRef, relation: string, type: string): Effect.Effect<ReadonlyArray<SubjectRef>, ReadError> =>
  Effect.gen(function* () {
    const walk: Walk = { ...base, type, memo: new Map<string, Expansion>() };
    const expansion = yield* expandRelation(walk, object, relation, 1, []);
    const concrete = Array.filter(expansion.ids, (id) => id !== wildcard);
    const checked = expansion.exact
      ? []
      : yield* Effect.forEach(
          concrete,
          (id) => Effect.map(check(evaluation(base)({ type, id }))(object, relation), (allowed) => (allowed ? Option.some(id) : Option.none())),
          { concurrency: base.limits.concurrency },
        );
    const confirmed = expansion.exact ? concrete : Array.getSomes(checked);
    const ids = expansion.exact && Array.contains(expansion.ids, wildcard) ? [wildcard, ...confirmed] : confirmed;
    if (ids.length > base.limits.maxResults) return yield* LimitExceeded.make({ bound: "results", max: base.limits.maxResults });
    return Array.map(Array.sort(ids, byText), (id): SubjectRef => ({ type, id }));
  });

