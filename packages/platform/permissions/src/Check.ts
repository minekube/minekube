/**
 * Evaluating a relation: does `subject` have `relation` on `object`? The model's rewrite of the relation is walked and
 * the tuples of each object it reaches are read from that object's shard, so the answer is as fresh as the shards.
 *
 * - A cycle (a relation that reaches itself) holds for nobody by that path: it is cut, and a result that depended on a
 *   cut is not remembered, since another path may decide it differently.
 * - Resolution is bounded: `maxDepth` hops from relation to relation across objects (`LimitExceeded` past it) and
 *   `maxReads` store reads for the whole call.
 * - Branches of a union (and the usersets and parents a relation fans out to) run concurrently, `concurrency` at a
 *   time, and the first allow ends the rest; the first deny ends an intersection.
 * - A branch that fails (a bound, a shard) does not hide an allow another branch found.
 */
import { Array, Effect, MutableRef, Option, Result, String } from "effect";
import { LimitExceeded, type StoreError } from "./Errors.ts";
import type { Model, Rewrite } from "./Model.ts";
import { type ObjectRef, type SubjectRef, formatObject, wildcard } from "./Ref.ts";
import { type Filter, type TupleStore, matches } from "./TupleStore.ts";
import { type Tuple, key } from "./Tuple.ts";

/** The bounds an engine holds itself to. */
export interface Limits {
  /** Hops from relation to relation, across objects, a check follows. */
  readonly maxDepth: number;
  /** Store reads (one per page) one call makes. */
  readonly maxReads: number;
  /** Branches evaluated at once. */
  readonly concurrency: number;
  /** Objects or subjects a list returns, and entries a reverse lookup may return. */
  readonly maxResults: number;
  /** Tuples one write changes. */
  readonly maxWrites: number;
  /** Tuples read from a shard at once. */
  readonly pageSize: number;
  /** Tuples one read of an object may return: past it the object is read by point lookups instead. */
  readonly maxSliceTuples: number;
}

export const defaultLimits: Limits = {
  maxDepth: 25,
  maxReads: 1000,
  concurrency: 10,
  maxResults: 1000,
  maxWrites: 100,
  pageSize: 100,
  maxSliceTuples: 1000,
};

/** What a failure of a read or an evaluation is. */
export type ReadError = StoreError | LimitExceeded;

/** What every call shares. */
export interface Base {
  readonly model: Model;
  readonly store: TupleStore["Service"];
  readonly limits: Limits;
  /** Tuples that hold for this call only: they are read as if the shard of their object had them, and never written. */
  readonly contextual: ReadonlyArray<Tuple>;
  readonly reads: MutableRef.MutableRef<number>;
  /** What the call read of each object, by object: an object is read once for the whole call. */
  readonly slices: Map<string, Slice>;
}

/** The tuples of one object the call has read, of the relations it has read them for. */
export interface Slice {
  readonly loaded: Set<string>;
  readonly stored: Array<Tuple>;
  /** Too many tuples for one read: this object is read by point lookups. */
  oversized: boolean;
}

/** A check of one subject: the results it settled are remembered for the call. */
export interface Evaluation extends Base {
  readonly subject: SubjectRef;
  readonly memo: Map<string, boolean>;
}

/** The answer for a relation of an object, and whether it is final: an answer that depended on a cut cycle is not. */
export interface Outcome {
  readonly allowed: boolean;
  readonly pure: boolean;
}

export const spend = (base: Base): Effect.Effect<void, LimitExceeded> =>
  Effect.suspend(() =>
    MutableRef.incrementAndGet(base.reads) > base.limits.maxReads ? Effect.fail(LimitExceeded.make({ bound: "reads", max: base.limits.maxReads })) : Effect.void);

const inContext = (base: Base, filter: Filter): ReadonlyArray<Tuple> => {
  const wanted = matches(filter);
  const name = formatObject(filter.object);
  return Array.filter(base.contextual, (tuple) => formatObject(tuple.object) === name && wanted(tuple));
};

const union = (stored: ReadonlyArray<Tuple>, contextual: ReadonlyArray<Tuple>): ReadonlyArray<Tuple> =>
  contextual.length === 0 ? stored : Array.dedupeWith([...stored, ...contextual], (left, right) => key(left) === key(right));

/** Every tuple the filter asks for (its pages, one read each), the call's contextual tuples among them. */
export const readAll = (base: Base) => (filter: Filter): Effect.Effect<ReadonlyArray<Tuple>, ReadError> =>
  Effect.gen(function* () {
    const shard = yield* base.store.shard(filter.object);
    const stored: Array<Tuple> = [];
    let after: Tuple | undefined;
    for (;;) {
      yield* spend(base);
      const page = yield* shard.read(after === undefined ? { ...filter, limit: base.limits.pageSize } : { ...filter, limit: base.limits.pageSize, after });
      stored.push(...page.tuples);
      if (page.next === undefined) break;
      after = page.next;
    }
    return union(stored, inContext(base, filter));
  });

/** Whether any tuple matches the filter: one read of one tuple. */
export const readsAny = (base: Base) => (filter: Filter): Effect.Effect<boolean, ReadError> =>
  Effect.gen(function* () {
    if (inContext(base, filter).length > 0) return true;
    yield* spend(base);
    const shard = yield* base.store.shard(filter.object);
    const page = yield* shard.read({ ...filter, limit: 1 });
    return page.tuples.length > 0;
  });

/** Reads, in one call to its shard, the tuples of `relations` of `object` that this call has not read yet. */
const ensure = (base: Base, object: ObjectRef, relations: ReadonlyArray<string>): Effect.Effect<void, ReadError> =>
  Effect.gen(function* () {
    const name = formatObject(object);
    const slice = base.slices.get(name) ?? { loaded: new Set<string>(), stored: [], oversized: false };
    base.slices.set(name, slice);
    const missing = Array.filter(relations, (relation) => !slice.loaded.has(relation));
    if (slice.oversized || missing.length === 0) return;
    yield* spend(base);
    const shard = yield* base.store.shard(object);
    const page = yield* shard.read({ object, relations: missing, limit: base.limits.maxSliceTuples });
    if (page.next !== undefined) {
      slice.oversized = true;
      return;
    }
    slice.stored.push(...page.tuples);
    for (const relation of missing) slice.loaded.add(relation);
  });

/** The tuples of `relation` of `object` the call has read, with the contextual ones; none if it has not, or the object is too large to read whole. */
const loaded = (base: Base, object: ObjectRef, relation: string): Option.Option<ReadonlyArray<Tuple>> => {
  const slice = base.slices.get(formatObject(object));
  if (slice === undefined || slice.oversized || !slice.loaded.has(relation)) return Option.none();
  return Option.some(union(Array.filter(slice.stored, (tuple) => tuple.relation === relation), inContext(base, { object, relation })));
};

/** What ends a combination early: the outcome that settles it. */
class Settled {
  constructor(readonly outcome: Outcome) {}
}

/**
 * Evaluates branches, `concurrency` at a time, until one `settles` the combination (an allow for a union, a deny for an
 * intersection), and then interrupts the rest. A branch that fails is held back: it fails the combination only if no
 * other branch settled it.
 */
const combine = <E>(
  branches: ReadonlyArray<Effect.Effect<Outcome, E>>,
  concurrency: number,
  settles: (outcome: Outcome) => boolean,
  otherwise: (outcomes: ReadonlyArray<Outcome>) => Outcome,
): Effect.Effect<Outcome, E> =>
  Effect.forEach(
    branches,
    (branch) =>
      Effect.tap(Effect.result(branch), (result) =>
        Result.isSuccess(result) && settles(result.success) ? Effect.fail(new Settled(result.success)) : Effect.void),
    { concurrency },
  ).pipe(
    Effect.flatMap((results) => {
      const failed = Array.findFirst(results, Result.isFailure);
      return Option.isSome(failed) ? Effect.fail(failed.value.failure) : Effect.succeed(otherwise(Array.getSuccesses(results)));
    }),
    Effect.catchIf((error): error is Settled => error instanceof Settled, (settled) => Effect.succeed(settled.outcome)),
  );

const allPure = (outcomes: ReadonlyArray<Outcome>): boolean => Array.every(outcomes, (outcome) => outcome.pure);

/** Whether any of the branches allows: the first that does ends the rest. */
export const anyOf = (concurrency: number) => <E>(branches: ReadonlyArray<Effect.Effect<Outcome, E>>): Effect.Effect<Outcome, E> =>
  combine(branches, concurrency, (outcome) => outcome.allowed, (outcomes) => ({ allowed: false, pure: allPure(outcomes) }));

/** Whether all of the branches allow: the first that denies ends the rest. */
export const allOf = (concurrency: number) => <E>(branches: ReadonlyArray<Effect.Effect<Outcome, E>>): Effect.Effect<Outcome, E> =>
  combine(branches, concurrency, (outcome) => !outcome.allowed, (outcomes) => ({ allowed: true, pure: allPure(outcomes) }));

const hasUsersets = (subjects: ReadonlyArray<string>): boolean => Array.some(subjects, String.includes("#"));

const inertDenial: Outcome = { allowed: false, pure: true };

const parentsOf = (call: Evaluation, object: ObjectRef, via: string): Effect.Effect<ReadonlyArray<Tuple>, ReadError> => {
  const own = loaded(call, object, via);
  return Option.isSome(own) ? Effect.succeed(Array.filter(own.value, (tuple) => tuple.subject.relation === undefined)) : readAll(call)({ object, relation: via, usersets: false });
};

const evaluate = (
  call: Evaluation,
  node: Rewrite,
  object: ObjectRef,
  relation: string,
  depth: number,
  path: ReadonlyArray<string>,
): Effect.Effect<Outcome, ReadError> => {
  const { subject } = call;
  const any = anyOf(call.limits.concurrency);
  const every = allOf(call.limits.concurrency);
  switch (node._tag) {
    case "Direct":
      return Effect.gen(function* () {
        const points = subject.relation === undefined ? [subject, { type: subject.type, id: wildcard }] : [subject];
        const own = loaded(call, object, relation);
        if (Option.isSome(own)) {
          if (Array.some(own.value, (tuple) => Array.some(points, (point) => tuple.subject.type === point.type && tuple.subject.id === point.id && tuple.subject.relation === point.relation))) {
            return { allowed: true, pure: true };
          }
        } else if (yield* readsAny(call)({ object, relation, subjects: points })) {
          return { allowed: true, pure: true };
        }
        if (!hasUsersets(node.subjects)) return inertDenial;
        const usersets = Option.isSome(own) ? Array.filter(own.value, (tuple) => tuple.subject.relation !== undefined) : yield* readAll(call)({ object, relation, usersets: true });
        return yield* any(
          Array.map(usersets, (tuple) =>
            tuple.subject.relation === undefined
              ? Effect.succeed(inertDenial)
              : resolveIn(call, { type: tuple.subject.type, id: tuple.subject.id }, tuple.subject.relation, depth + 1, path)),
        );
      });
    case "Computed":
      return resolveIn(call, object, node.relation, depth + 1, path);
    case "Through":
      return Effect.flatMap(parentsOf(call, object, node.via), (parents) =>
        any(
          Array.map(
            Array.filter(parents, (tuple) => tuple.subject.id !== wildcard),
            (tuple) => resolveIn(call, { type: tuple.subject.type, id: tuple.subject.id }, node.relation, depth + 1, path),
          ),
        ));
    case "Union":
      return any(Array.map(node.of, (child) => evaluate(call, child, object, relation, depth, path)));
    case "Intersection":
      return every(Array.map(node.of, (child) => evaluate(call, child, object, relation, depth, path)));
    case "Exclusion":
      return Effect.gen(function* () {
        const base = yield* evaluate(call, node.base, object, relation, depth, path);
        if (!base.allowed) return base;
        const subtract = yield* evaluate(call, node.subtract, object, relation, depth, path);
        return { allowed: !subtract.allowed, pure: base.pure && subtract.pure };
      });
  }
};

const resolveIn = (
  call: Evaluation,
  object: ObjectRef,
  relation: string,
  depth: number,
  path: ReadonlyArray<string>,
): Effect.Effect<Outcome, ReadError> => {
  const here = `${formatObject(object)}#${relation}`;
  if (Array.contains(path, here)) return Effect.succeed({ allowed: false, pure: false });
  const known = call.memo.get(here);
  if (known !== undefined) return Effect.succeed({ allowed: known, pure: true });
  if (depth > call.limits.maxDepth) return Effect.fail(LimitExceeded.make({ bound: "depth", max: call.limits.maxDepth }));
  return Option.match(call.model.relation(object.type, relation), {
    onNone: () => Effect.succeed(inertDenial),
    onSome: ({ rewrite }) =>
      Effect.flatMap(ensure(call, object, call.model.readsOf(object.type, relation)), () =>
        Effect.tap(evaluate(call, rewrite, object, relation, depth, [...path, here]), (outcome) =>
          Effect.sync(() => {
            if (outcome.pure) call.memo.set(here, outcome.allowed);
          }))),
  });
};

/** A fresh evaluation of `subject`: what it settles is remembered for the evaluation's checks. */
export const evaluation = (base: Base) => (subject: SubjectRef): Evaluation => ({ ...base, subject, memo: new Map<string, boolean>() });

/** Whether the evaluation's subject has `relation` on `object`. */
export const check = (call: Evaluation) => (object: ObjectRef, relation: string): Effect.Effect<boolean, ReadError> =>
  Effect.map(resolveIn(call, object, relation, 1, []), (outcome) => outcome.allowed);
