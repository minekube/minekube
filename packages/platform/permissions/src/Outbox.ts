/**
 * The outbox of a shard: every change the shard made to its tuples, numbered, written in the same transaction as the
 * change. Delivery to the derived indexes (`ReverseIndex`) is at least once and acknowledged after the index took the
 * entries, so no change is lost to a crash and a repeat does no harm (the index skips what it has).
 */
import { Effect } from "effect";
import type { StoreError } from "./Errors.ts";
import { ReverseIndex } from "./ReverseIndex.ts";
import type { OutboxEntry } from "./Tuple.ts";

export interface Outbox {
  /** The shard's name: the index keeps its watermark per source. */
  readonly source: string;
  /** The oldest entries not yet acknowledged, in order, at most `limit`. */
  readonly pending: (limit: number) => Effect.Effect<ReadonlyArray<OutboxEntry>, StoreError>;
  /** Forgets the entries up to and including `seq`. */
  readonly ack: (seq: number) => Effect.Effect<void, StoreError>;
}

/** The entries `drain` hands over at once. */
export const defaultBatch = 100;

/** Delivers everything pending to the index, batch by batch, and acknowledges each after it was delivered. Returns how many entries it delivered. */
export const drain = (options: { readonly outbox: Outbox; readonly batch?: number }): Effect.Effect<number, StoreError, ReverseIndex> =>
  Effect.gen(function* () {
    const { outbox, batch = defaultBatch } = options;
    const index = yield* ReverseIndex;
    let delivered = 0;
    for (;;) {
      const entries = yield* outbox.pending(batch);
      const last = entries[entries.length - 1];
      if (last === undefined) return delivered;
      yield* index.deliver(outbox.source, entries);
      yield* outbox.ack(last.seq);
      delivered += entries.length;
    }
  });
