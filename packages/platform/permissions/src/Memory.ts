/**
 * The engine's storage in memory, for tests and for development: the same contracts as `Sqlite`, with a shard per
 * owner, an outbox per shard and a reverse index, all behind the services. Every effect completes synchronously.
 */
import { Array, Effect, Layer, Order } from "effect";
import type { StoreError } from "./Errors.ts";
import { type IndexEntry, type Lookup, ReverseIndex } from "./ReverseIndex.ts";
import { type ObjectRef, formatObject, formatSubject } from "./Ref.ts";
import { type Outbox, drain as drainOutbox } from "./Outbox.ts";
import { type Filter, type Page, type Shard, TupleStore, serve } from "./TupleStore.ts";
import { type Changes, type OutboxEntry, type Tuple, type WriteResult, key } from "./Tuple.ts";

/** A shard and its outbox. */
export interface MemoryShard {
  readonly shard: Shard;
  readonly outbox: Outbox;
}

/** A shard that keeps its tuples in memory, with an outbox of every change. */
export const shard = (id: string): Effect.Effect<MemoryShard> =>
  Effect.sync(() => {
    const byObject = new Map<string, Map<string, Tuple>>();
    let log: ReadonlyArray<OutboxEntry> = [];
    let seq = 0;

    const read = (filter: Filter): Effect.Effect<Page> => Effect.sync(() => serve(filter)(byObject.get(formatObject(filter.object))?.values() ?? []));

    const write = (changes: Changes): Effect.Effect<WriteResult> =>
      Effect.sync(() => {
        let added = 0;
        let removed = 0;
        const record = (op: "add" | "delete", tuple: Tuple) => {
          seq += 1;
          log = [...log, { seq, op, tuple }];
        };
        for (const tuple of changes.deletes) {
          const own = byObject.get(formatObject(tuple.object));
          if (own?.delete(key(tuple)) === true) {
            removed += 1;
            record("delete", tuple);
          }
        }
        for (const tuple of changes.adds) {
          const name = formatObject(tuple.object);
          const own = byObject.get(name) ?? new Map<string, Tuple>();
          byObject.set(name, own);
          if (!own.has(key(tuple))) {
            own.set(key(tuple), tuple);
            added += 1;
            record("add", tuple);
          }
        }
        return { added, removed };
      });

    const outbox: Outbox = {
      source: id,
      pending: (limit) => Effect.sync(() => Array.take(log, limit)),
      ack: (upTo) => Effect.sync(() => {
        log = Array.filter(log, (entry) => entry.seq > upTo);
      }),
    };
    return { shard: { id, read, write }, outbox };
  });

const bySeq = Order.mapInput(Order.Number, (entry: OutboxEntry) => entry.seq);

/** The reverse index in memory. */
export const reverseIndex: Effect.Effect<ReverseIndex["Service"]> = Effect.sync(() => {
  const bySubject = new Map<string, Map<string, IndexEntry>>();
  const watermarks = new Map<string, number>();
  const entryKey = (entry: IndexEntry) => `${formatObject(entry.object)}#${entry.relation}`;
  return ReverseIndex.of({
    lookup: (query: Lookup) =>
      Effect.sync(() => {
        const entries = [...(bySubject.get(formatSubject(query.subject))?.values() ?? [])];
        const wanted = Array.filter(entries, (entry) =>
          (query.objectType === undefined || entry.object.type === query.objectType) && (query.relation === undefined || entry.relation === query.relation));
        return Array.take(Array.sort(wanted, Order.mapInput(Order.String, (entry: IndexEntry) => `${entry.object.type}\u0000${entry.relation}\u0000${entry.object.id}`)), query.limit);
      }),
    deliver: (source, entries) =>
      Effect.sync(() => {
        const watermark = watermarks.get(source) ?? 0;
        const fresh = Array.filter(entries, (entry) => entry.seq > watermark);
        for (const entry of Array.sort(fresh, bySeq)) {
          const at = formatSubject(entry.tuple.subject);
          const entryOf: IndexEntry = { object: entry.tuple.object, relation: entry.tuple.relation };
          if (entry.op === "add") bySubject.set(at, (bySubject.get(at) ?? new Map<string, IndexEntry>()).set(entryKey(entryOf), entryOf));
          else bySubject.get(at)?.delete(entryKey(entryOf));
          watermarks.set(source, entry.seq);
        }
        return { applied: fresh.length, skipped: entries.length - fresh.length };
      }),
  });
});

/** Shards made as objects are routed to them, and one reverse index. */
export interface Cluster {
  readonly store: TupleStore["Service"];
  readonly index: ReverseIndex["Service"];
  /** The shards made so far, with their outboxes. */
  readonly shards: Effect.Effect<ReadonlyArray<MemoryShard>>;
  /** Delivers every shard's outbox to the index. */
  readonly drain: Effect.Effect<void, StoreError>;
  /** Both services as a layer. */
  readonly layer: Layer.Layer<TupleStore | ReverseIndex>;
}

/** A named shard per owner: `owner` says which owns an object (one for all objects by default). */
export const cluster = (owner: (object: ObjectRef) => string = () => "memory"): Effect.Effect<Cluster> =>
  Effect.gen(function* () {
    const made = new Map<string, MemoryShard>();
    const index = yield* reverseIndex;
    const store = TupleStore.of({
      shard: (object) =>
        Effect.suspend(() => {
          const id = owner(object);
          const found = made.get(id);
          return found === undefined
            ? Effect.map(shard(id), (created) => {
                made.set(id, created);
                return created.shard;
              })
            : Effect.succeed(found.shard);
        }),
    });
    const shards = Effect.sync(() => [...made.values()]);
    const drain = Effect.flatMap(shards, (all) =>
      Effect.forEach(all, ({ outbox }) => Effect.provideService(drainOutbox({ outbox }), ReverseIndex, index), { discard: true, concurrency: 1 }));
    return { store, index, shards, drain, layer: Layer.mergeAll(Layer.succeed(TupleStore, store), Layer.succeed(ReverseIndex, index)) };
  });
