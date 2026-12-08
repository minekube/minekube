/**
 * The derived index `listObjects` reads: for a subject, the tuples that name it, across every shard. It is fed from
 * the shards' outboxes (`Outbox.drain`), so it lags a grant by the delivery, and it is never trusted alone: the engine
 * checks every object the index suggests against the owning shard, so a revoke is seen at once and a stale entry only
 * costs a check.
 */
import { Context, Effect, Schema } from "effect";
import type { StoreError } from "./Errors.ts";
import { ObjectRef, type SubjectRef } from "./Ref.ts";
import type { OutboxEntry } from "./Tuple.ts";

/** The tuples that name a subject exactly (its own relation, or none for an object), and optionally of one type and relation. */
export interface Lookup {
  readonly subject: SubjectRef;
  readonly objectType?: string;
  readonly relation?: string;
  /** At most this many entries. */
  readonly limit: number;
}

/** A tuple that names the subject: `object#relation`. */
export const IndexEntry = Schema.Struct({ object: ObjectRef, relation: Schema.String }).annotate({ identifier: "IndexEntry" });
export type IndexEntry = typeof IndexEntry.Type;

/** How many entries of a delivery changed the index, and how many it had already. */
export const Delivered = Schema.Struct({ applied: Schema.Int, skipped: Schema.Int }).annotate({ identifier: "Delivered" });
export type Delivered = typeof Delivered.Type;

export class ReverseIndex extends Context.Service<ReverseIndex, {
  readonly lookup: (query: Lookup) => Effect.Effect<ReadonlyArray<IndexEntry>, StoreError>;
  /**
   * Applies a shard's entries, which are numbered in the order it made them. Idempotent: the index remembers the last
   * number it applied of each `source`, and skips what is at or below it, so a delivery that is repeated, or resumed
   * after a crash between delivering and acknowledging, changes nothing. Entries of one source arrive in order.
   */
  readonly deliver: (source: string, entries: ReadonlyArray<OutboxEntry>) => Effect.Effect<Delivered, StoreError>;
}>()("@minekube/permissions/ReverseIndex") {}
