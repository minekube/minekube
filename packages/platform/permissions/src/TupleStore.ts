/**
 * Where tuples live. The tuples of an object are kept by the store that owns the object, in the Minekube API the
 * Durable Object of the network (written in the same SQLite transaction as the network's own state), so a check reads
 * the owners and a revoke is seen at once. A `Shard` is one such store; the `TupleStore` service routes an object to its
 * shard, a function the caller provides (`network:play` to play's Durable Object).
 *
 * A shard keeps the tuples of the objects it owns and nothing about other shards: it never joins. Everything that
 * crosses objects (a group's members, an organization's networks) the engine follows by reading the owner of each
 * object in turn, and everything that crosses shards for listing is derived through the outbox (`Outbox`, `ReverseIndex`).
 */
import { Array, Context, Effect, Layer, Option, Order, Predicate } from "effect";
import type { StoreError } from "./Errors.ts";
import type { ObjectRef, SubjectRef } from "./Ref.ts";
import type { Changes, Tuple, WriteResult } from "./Tuple.ts";

/** Which tuples of one object to read. */
export interface Filter {
  readonly object: ObjectRef;
  readonly relation?: string;
  /** Only tuples of one of these relations: everything an object visit needs in one read. */
  readonly relations?: ReadonlyArray<string>;
  /** Only tuples that name one of these subjects: a point lookup. */
  readonly subjects?: ReadonlyArray<SubjectRef>;
  /** Only tuples that name a subject of this type. */
  readonly subjectType?: string;
  /** `true`: only usersets (`group:x#member`); `false`: only objects and wildcards. */
  readonly usersets?: boolean;
  /** At most this many tuples (a store may return fewer). */
  readonly limit?: number;
  /** Only tuples after this one, in the order of `order`: the `next` of the page before. */
  readonly after?: Tuple;
}

/** Tuples in the order of `order`; `next` is the last of them when there are more, to ask for the page after it. */
export interface Page {
  readonly tuples: ReadonlyArray<Tuple>;
  readonly next?: Tuple;
}

/**
 * The store of the objects it owns. Reads are for one object. A write is atomic (all of it or none) and idempotent: a
 * tuple that is there is not added again, one that is gone is not deleted again, and only real changes reach the outbox.
 * An implementation may run it in the caller's transaction, as `Sqlite` does when the caller wraps the effect in the
 * database's `transactionSync`: its effects complete synchronously.
 */
export interface Shard {
  /** The shard's name, which a write groups its tuples by (a Durable Object's name). */
  readonly id: string;
  readonly read: (filter: Filter) => Effect.Effect<Page, StoreError>;
  readonly write: (changes: Changes) => Effect.Effect<WriteResult, StoreError>;
}

export class TupleStore extends Context.Service<TupleStore, {
  /** The shard that owns `object`: the same one every time. */
  readonly shard: (object: ObjectRef) => Effect.Effect<Shard, StoreError>;
}>()("@minekube/permissions/TupleStore") {}

/** Every object is owned by this one shard. */
export const single = (shard: Shard): Layer.Layer<TupleStore> => Layer.succeed(TupleStore, TupleStore.of({ shard: () => Effect.succeed(shard) }));

/** Each object is owned by the shard `route` names: `network:play` to the Durable Object of play. */
export const routed = (route: (object: ObjectRef) => Effect.Effect<Shard, StoreError>): Layer.Layer<TupleStore> =>
  Layer.succeed(TupleStore, TupleStore.of({ shard: route }));

/** The order tuples of one object come in: by relation, then subject type, id and userset relation. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Order takes both operands, as Effect's own do
export const order: Order.Order<Tuple> = Order.combineAll([
  Order.mapInput(Order.String, (tuple: Tuple) => tuple.relation),
  Order.mapInput(Order.String, (tuple: Tuple) => tuple.subject.type),
  Order.mapInput(Order.String, (tuple: Tuple) => tuple.subject.id),
  Order.mapInput(Order.String, (tuple: Tuple) => tuple.subject.relation ?? ""),
]);

/** Whether a tuple of the filter's object is one it asks for (everything but `limit` and `after`). */
export const matches = (filter: Filter): Predicate.Predicate<Tuple> => (tuple) =>
  (filter.relation === undefined || tuple.relation === filter.relation) &&
  (filter.relations === undefined || Array.contains(filter.relations, tuple.relation)) &&
  (filter.subjectType === undefined || tuple.subject.type === filter.subjectType) &&
  (filter.usersets === undefined || (tuple.subject.relation !== undefined) === filter.usersets) &&
  (filter.subjects === undefined ||
    Array.some(filter.subjects, (subject) => subject.type === tuple.subject.type && subject.id === tuple.subject.id && subject.relation === tuple.subject.relation));

/** The page a filter asks for out of an object's tuples: the ones it matches, in order, after `after`, at most `limit`. */
export const serve = (filter: Filter) => (tuples: Iterable<Tuple>): Page => {
  const found = Array.sort(Array.filter(tuples, matches(filter)), order);
  const after = filter.after;
  const rest = after === undefined ? found : Array.filter(found, (tuple) => order(tuple, after) > 0);
  const limit = filter.limit ?? rest.length;
  const page = Array.take(rest, limit);
  const last = Array.last(page);
  return rest.length > limit && Option.isSome(last) ? { tuples: page, next: last.value } : { tuples: page };
};
