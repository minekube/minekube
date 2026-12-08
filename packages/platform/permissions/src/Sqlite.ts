/**
 * The engine's storage over SQLite, for a Durable Object's `ctx.storage` and for `bun:sqlite` in tests. All it needs
 * is the part of both that is the same: `sql.exec(query, ...bindings)` returning a cursor with `toArray()` and
 * `one()`, and `transactionSync`.
 *
 * Cost is what Durable Object SQLite bills: rows read and rows written, an index adding a row written to every write.
 * So there is no index beyond the primary keys, which are the tables themselves (`WITHOUT ROWID`), each chosen by the
 * query that needs it:
 *
 * - `permissions_tuples (object_type, object_id, relation, subject_type, subject_id, subject_relation)`: an object's
 *   tuples are one contiguous range (a check, the cache fill), a relation's a sub-range, a point lookup an exact key,
 *   and the key makes a write idempotent. Nothing reads tuples by subject: that is the reverse index's job, in another
 *   store, so the owner pays no index row for it.
 * - `permissions_outbox (seq)`: the rowid, read in order and deleted up to a number. No `AUTOINCREMENT`, which writes a
 *   row of its own to `sqlite_sequence` with every insert: the numbers are kept by the shard and, once all are
 *   acknowledged, by one row of `permissions_meta` per acknowledgement.
 * - `permissions_index (subject..., object_type, relation, object_id)`: one lookup by subject (and optionally object
 *   type and relation) is a prefix of it.
 *
 * A grant writes two rows (the tuple, its outbox entry) and the delivery later deletes the entry (one row, and one
 * `permissions_meta` row per batch of up to 100). An object's tuples are read once, whole, and kept in memory (bounded,
 * least recently used out): the shard is the only writer, so the copy is exact while it lives and a warm check reads no
 * row. Writes go in batches of statements (as many rows to a statement as the 100 bound parameters of a Durable Object
 * allow), skip tuples already in the requested state and write outbox entries for the rest in the same transaction.
 *
 * Every effect here completes synchronously, so a Durable Object can run a write in the same transaction as its own
 * state: `ctx.storage.transactionSync(() => { save(); Effect.runSync(shard.write(changes)); })` with
 * `transactions: "joined"`, which leaves the transaction to the caller. If the caller rolls its transaction back after
 * the write, it calls `invalidate`, which drops the cache so it is read again. By default a write runs in a transaction
 * of its own (`transactionSync`), which is atomic as the contract demands.
 */
import { Array, Effect, Option, Schema } from "effect";
import { StoreError } from "./Errors.ts";
import type { Outbox } from "./Outbox.ts";
import { formatObject, type SubjectRef } from "./Ref.ts";
import { type IndexEntry, type Lookup, ReverseIndex } from "./ReverseIndex.ts";
import { type Filter, type Page, type Shard, order, serve } from "./TupleStore.ts";
import { type Changes, type OutboxEntry, type Tuple, type WriteResult, key } from "./Tuple.ts";

/** What a column holds here. */
export type SqlValue = string | number | null;

/** The rows of a statement; `rowsRead` and `rowsWritten` are what a Durable Object bills for it. */
export interface SqlCursor<Row> {
  readonly rowsRead?: number;
  readonly rowsWritten?: number;
  toArray(): Array<Row>;
  one(): Row;
}

/** The part of `ctx.storage.sql` the engine uses. */
export interface Sql {
  exec<Row extends Record<string, SqlValue>>(query: string, ...bindings: ReadonlyArray<SqlValue>): SqlCursor<Row>;
}

/** The part of `ctx.storage` the engine uses: pass it as it is. */
export interface Database {
  readonly sql: Sql;
  transactionSync<A>(callback: () => A): A;
}

/** Where a write's transaction comes from. */
export type Transactions =
  /** The write opens its own with `transactionSync`. */
  | "own"
  /** The caller has one open (`transactionSync` around the write) and it is theirs to commit or roll back. */
  | "joined";

/** What a shard did since it was made (or `resetStats`): the numbers a test, or an operator, holds the cost to. */
export interface Stats {
  /** `read` calls: objects visited. */
  readonly reads: number;
  /** `write` calls. */
  readonly writes: number;
  /** SQL statements run. */
  readonly queries: number;
  /** Rows read, as the database counts them (the rows returned where it does not). */
  readonly rowsRead: number;
  /** Rows written: tuples, outbox entries, their deletion, acknowledgements. */
  readonly rowsWritten: number;
  /** Reads answered from the cache, and those that filled it or went around it. */
  readonly cacheHits: number;
  readonly cacheMisses: number;
}

const migrations = [
  `CREATE TABLE IF NOT EXISTS permissions_tuples (
    object_type TEXT NOT NULL, object_id TEXT NOT NULL, relation TEXT NOT NULL,
    subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_relation TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (object_type, object_id, relation, subject_type, subject_id, subject_relation)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS permissions_outbox (
    seq INTEGER PRIMARY KEY, op TEXT NOT NULL,
    object_type TEXT NOT NULL, object_id TEXT NOT NULL, relation TEXT NOT NULL,
    subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_relation TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS permissions_meta (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS permissions_index (
    subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, subject_relation TEXT NOT NULL,
    object_type TEXT NOT NULL, relation TEXT NOT NULL, object_id TEXT NOT NULL,
    PRIMARY KEY (subject_type, subject_id, subject_relation, object_type, relation, object_id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS permissions_sources (source TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID`,
];

/** A Durable Object binds at most 100 parameters to a statement. */
const maxParameters = 100;

const failure = (operation: string) => (error: unknown) => StoreError.make({ operation, error });

/** Runs `body` as an Effect that fails with a `StoreError` if it throws, as SQL does. */
const attempt = <A>(operation: string, body: () => A): Effect.Effect<A, StoreError> => Effect.try({ try: body, catch: failure(operation) });

const TupleRow = Schema.Struct({
  object_type: Schema.String,
  object_id: Schema.String,
  relation: Schema.String,
  subject_type: Schema.String,
  subject_id: Schema.String,
  subject_relation: Schema.String,
});
type TupleRow = typeof TupleRow.Type;

const EntryRow = Schema.Struct({
  seq: Schema.Int,
  op: Schema.Literals(["add", "delete"]),
  object_type: Schema.String,
  object_id: Schema.String,
  relation: Schema.String,
  subject_type: Schema.String,
  subject_id: Schema.String,
  subject_relation: Schema.String,
});

const IndexRow = Schema.Struct({ object_type: Schema.String, object_id: Schema.String, relation: Schema.String });
const NumberRow = Schema.Struct({ value: Schema.NullOr(Schema.Finite) });

const decodeRows = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, rows: ReadonlyArray<unknown>, operation: string) =>
  Effect.forEach(rows, (row) => Schema.decodeUnknownEffect(schema)(row), { concurrency: 1 }).pipe(Effect.mapError(failure(operation)));

const subjectOfRow = (type: string, id: string, relation: string): SubjectRef => (relation === "" ? { type, id } : { type, id, relation });

const tupleOfRow = (row: TupleRow): Tuple => ({
  object: { type: row.object_type, id: row.object_id },
  relation: row.relation,
  subject: subjectOfRow(row.subject_type, row.subject_id, row.subject_relation),
});

const columns = (tuple: Tuple): ReadonlyArray<SqlValue> => [
  tuple.object.type,
  tuple.object.id,
  tuple.relation,
  tuple.subject.type,
  tuple.subject.id,
  tuple.subject.relation ?? "",
];

/** Groups of rows that fit one statement. */
const chunked = <A>(rows: ReadonlyArray<A>, parameters: number): ReadonlyArray<ReadonlyArray<A>> => Array.chunksOf(rows, Math.floor(maxParameters / parameters));

const placeholders = (rows: number, parameters: number): string => Array.join(Array.makeBy(rows, () => `(${Array.join(Array.makeBy(parameters, () => "?"), ", ")})`), ", ");

const tupleColumns = "object_type, object_id, relation, subject_type, subject_id, subject_relation";

/** The tables the engine keeps, created if they are not there. */
export const migrate = (database: Database): Effect.Effect<void, StoreError> =>
  attempt("migrate", () => {
    for (const statement of migrations) database.sql.exec(statement).toArray();
  });

/** A shard, its outbox, and the means to look at and manage it. */
export interface SqliteShard {
  readonly shard: Shard;
  readonly outbox: Outbox;
  readonly stats: Effect.Effect<Stats>;
  readonly resetStats: Effect.Effect<void>;
  /** Drops the cache: after the caller rolled back a transaction that a `joined` write was part of. */
  readonly invalidate: Effect.Effect<void>;
}

export interface ShardOptions {
  readonly database: Database;
  /** The shard's name, which is also the outbox's source: a Durable Object's name. */
  readonly id: string;
  readonly transactions?: Transactions;
  /**
   * What the cache of whole objects holds, at most: `tuples` in all (10 000), and `objectTuples` of one object
   * (1 000: a larger one is read by the query of each read instead). `false`: no cache.
   */
  readonly cache?: { readonly tuples?: number; readonly objectTuples?: number } | false;
  /** Whether changes are written to the outbox (`true`): without an index to feed, they need not be. */
  readonly outbox?: boolean;
}

/** A shard whose tuples and outbox are tables of `database`. */
export const shard = (options: ShardOptions): Effect.Effect<SqliteShard, StoreError> =>
  Effect.gen(function* () {
    const { database, id, transactions = "own", outbox: useOutbox = true } = options;
    const cacheOptions = options.cache === false ? undefined : { tuples: options.cache?.tuples ?? 10_000, objectTuples: options.cache?.objectTuples ?? 1_000 };
    yield* migrate(database);

    const stats = { reads: 0, writes: 0, queries: 0, rowsRead: 0, rowsWritten: 0, cacheHits: 0, cacheMisses: 0 };
    const exec = (query: string, bindings: ReadonlyArray<SqlValue>): Array<Record<string, SqlValue>> => {
      const cursor = database.sql.exec(query, ...bindings);
      const rows = cursor.toArray();
      stats.queries += 1;
      stats.rowsRead += cursor.rowsRead ?? rows.length;
      stats.rowsWritten += cursor.rowsWritten ?? 0;
      return rows;
    };
    /** A statement that writes `RETURNING` what it changed: the rows it returns are the rows written, where the database does not say. */
    const execWrite = (query: string, bindings: ReadonlyArray<SqlValue>): Array<Record<string, SqlValue>> => {
      const cursor = database.sql.exec(query, ...bindings);
      const rows = cursor.toArray();
      stats.queries += 1;
      stats.rowsRead += cursor.rowsRead ?? 0;
      stats.rowsWritten += cursor.rowsWritten ?? rows.length;
      return rows;
    };

    // The cache: an object's tuples, in order, as the shard has them. Oldest first, so the first key is the one to drop.
    const cache = new Map<string, ReadonlyArray<Tuple>>();
    const oversized = new Set<string>();
    let cached = 0;
    const forget = (name: string) => {
      cached -= cache.get(name)?.length ?? 0;
      cache.delete(name);
    };
    const remember = (name: string, tuples: ReadonlyArray<Tuple>) => {
      forget(name);
      cache.set(name, tuples);
      cached += tuples.length;
      for (const [oldest, kept] of cache) {
        if (cached <= (cacheOptions?.tuples ?? 0) || oldest === name) break;
        cached -= kept.length;
        cache.delete(oldest);
      }
    };
    const touch = (name: string, tuples: ReadonlyArray<Tuple>) => {
      cache.delete(name);
      cache.set(name, tuples);
    };

    const lastSeq = Effect.gen(function* () {
      const rows = yield* attempt("seq", () => [
        ...exec(`SELECT MAX(seq) AS value FROM permissions_outbox`, []),
        ...exec(`SELECT value FROM permissions_meta WHERE name = 'acked'`, []),
      ]);
      const values = yield* decodeRows(NumberRow, rows, "seq");
      return Array.reduce(values, 0, (most, row) => Math.max(most, row.value ?? 0));
    });
    let nextSeq = (yield* lastSeq) + 1;
    stats.queries = 0;
    stats.rowsRead = 0;

    const query = (filter: Filter): Effect.Effect<ReadonlyArray<Tuple>, StoreError> =>
      Effect.gen(function* () {
        const where: Array<string> = ["object_type = ?", "object_id = ?"];
        const bindings: Array<SqlValue> = [filter.object.type, filter.object.id];
        if (filter.relation !== undefined) {
          where.push("relation = ?");
          bindings.push(filter.relation);
        }
        if (filter.relations !== undefined) {
          where.push(filter.relations.length === 0 ? "0" : `relation IN (${Array.join(Array.map(filter.relations, () => "?"), ", ")})`);
          bindings.push(...filter.relations);
        }
        if (filter.subjectType !== undefined) {
          where.push("subject_type = ?");
          bindings.push(filter.subjectType);
        }
        if (filter.usersets !== undefined) where.push(filter.usersets ? "subject_relation <> ''" : "subject_relation = ''");
        if (filter.subjects !== undefined) {
          where.push(filter.subjects.length === 0 ? "0" : `(${Array.join(Array.map(filter.subjects, () => "(subject_type = ? AND subject_id = ? AND subject_relation = ?)"), " OR ")})`);
          for (const subject of filter.subjects) bindings.push(subject.type, subject.id, subject.relation ?? "");
        }
        const after = filter.after;
        if (after !== undefined) {
          where.push("(relation, subject_type, subject_id, subject_relation) > (?, ?, ?, ?)");
          bindings.push(after.relation, after.subject.type, after.subject.id, after.subject.relation ?? "");
        }
        if (filter.limit !== undefined) bindings.push(filter.limit + 1);
        const rows = yield* attempt("read", () =>
          exec(
            `SELECT ${tupleColumns} FROM permissions_tuples WHERE ${Array.join(where, " AND ")} ORDER BY relation, subject_type, subject_id, subject_relation${filter.limit === undefined ? "" : " LIMIT ?"}`,
            bindings,
          ));
        const decoded = yield* decodeRows(TupleRow, rows, "read");
        return Array.map(decoded, tupleOfRow);
      });

    const read = (filter: Filter): Effect.Effect<Page, StoreError> =>
      Effect.gen(function* () {
        stats.reads += 1;
        const name = formatObject(filter.object);
        if (cacheOptions !== undefined && !oversized.has(name)) {
          const known = cache.get(name);
          if (known !== undefined) {
            stats.cacheHits += 1;
            touch(name, known);
            return serve(filter)(known);
          }
          stats.cacheMisses += 1;
          const all = yield* query({ object: filter.object, limit: cacheOptions.objectTuples });
          if (all.length <= cacheOptions.objectTuples) {
            remember(name, all);
            return serve(filter)(all);
          }
          oversized.add(name);
        }
        const tuples = yield* query(filter);
        const limited = filter.limit === undefined ? tuples : Array.take(tuples, filter.limit);
        const last = Array.last(limited);
        return tuples.length > limited.length && Option.isSome(last) ? { tuples: limited, next: last.value } : { tuples: limited };
      });

    /** A tuple's state as the cache knows it; none if the object is not cached. */
    const known = (tuple: Tuple): Option.Option<boolean> =>
      Option.map(Option.fromNullishOr(cache.get(formatObject(tuple.object))), (tuples) => Array.some(tuples, (held) => key(held) === key(tuple)));

    const apply = (changes: Changes): { readonly removed: ReadonlyArray<Tuple>; readonly added: ReadonlyArray<Tuple> } => {
      const deletes = Array.filter(Array.dedupeWith(changes.deletes, (left, right) => key(left) === key(right)), (tuple) => Option.getOrElse(known(tuple), () => true));
      const adds = Array.filter(Array.dedupeWith(changes.adds, (left, right) => key(left) === key(right)), (tuple) => !Option.getOrElse(known(tuple), () => false));
      const removed = Array.flatMap(chunked(deletes, 6), (group) =>
        Array.map(
          execWrite(`DELETE FROM permissions_tuples WHERE (${tupleColumns}) IN (VALUES ${placeholders(group.length, 6)}) RETURNING ${tupleColumns}`, Array.flatMap(group, columns)),
          (row) => row,
        ));
      const added = Array.flatMap(chunked(adds, 6), (group) =>
        execWrite(
          `INSERT INTO permissions_tuples (${tupleColumns}) VALUES ${placeholders(group.length, 6)} ON CONFLICT DO NOTHING RETURNING ${tupleColumns}`,
          Array.flatMap(group, columns),
        ));
      const decode = (rows: ReadonlyArray<Record<string, SqlValue>>) =>
        Array.map(rows, (row) =>
          tupleOfRow({
            object_type: String(row["object_type"]),
            object_id: String(row["object_id"]),
            relation: String(row["relation"]),
            subject_type: String(row["subject_type"]),
            subject_id: String(row["subject_id"]),
            subject_relation: String(row["subject_relation"]),
          }));
      const removedTuples = decode(removed);
      const addedTuples = decode(added);
      if (useOutbox) {
        const entries = [...Array.map(removedTuples, (tuple) => ({ op: "delete", tuple })), ...Array.map(addedTuples, (tuple) => ({ op: "add", tuple }))];
        for (const group of chunked(entries, 8)) {
          const bindings: Array<SqlValue> = [];
          for (const { op, tuple } of group) {
            bindings.push(nextSeq, op, ...columns(tuple));
            nextSeq += 1;
          }
          execWrite(`INSERT INTO permissions_outbox (seq, op, ${tupleColumns}) VALUES ${placeholders(group.length, 8)} RETURNING seq`, bindings);
        }
      }
      return { removed: removedTuples, added: addedTuples };
    };

    /** The cache after a change: an object that is cached holds its tuples as the database does. */
    const patch = (removed: ReadonlyArray<Tuple>, added: ReadonlyArray<Tuple>) => {
      const touched = new Set<string>([...Array.map(removed, (tuple) => formatObject(tuple.object)), ...Array.map(added, (tuple) => formatObject(tuple.object))]);
      for (const name of touched) {
        oversized.delete(name);
        const held = cache.get(name);
        if (held === undefined) continue;
        const gone = new Set(Array.map(Array.filter(removed, (tuple) => formatObject(tuple.object) === name), key));
        const fresh = Array.filter(added, (tuple) => formatObject(tuple.object) === name);
        remember(name, Array.sort([...Array.filter(held, (tuple) => !gone.has(key(tuple))), ...fresh], order));
      }
    };

    const write = (changes: Changes): Effect.Effect<WriteResult, StoreError> =>
      attempt("write", () => {
        stats.writes += 1;
        const changed = transactions === "own" ? database.transactionSync(() => apply(changes)) : apply(changes);
        patch(changed.removed, changed.added);
        return { added: changed.added.length, removed: changed.removed.length };
      }).pipe(
        Effect.tapError(() => Effect.sync(() => {
          cache.clear();
          cached = 0;
          oversized.clear();
        })),
      );

    const outbox: Outbox = {
      source: id,
      pending: (limit) =>
        Effect.gen(function* () {
          const rows = yield* attempt("outbox.pending", () => exec(`SELECT * FROM permissions_outbox ORDER BY seq LIMIT ?`, [limit]));
          const decoded = yield* decodeRows(EntryRow, rows, "outbox.pending");
          return Array.map(decoded, (row): OutboxEntry => ({ seq: row.seq, op: row.op, tuple: tupleOfRow(row) }));
        }),
      ack: (seq) =>
        attempt("outbox.ack", () => {
          const deleted = execWrite(`DELETE FROM permissions_outbox WHERE seq <= ? RETURNING seq`, [seq]);
          if (deleted.length > 0) {
            execWrite(`INSERT INTO permissions_meta (name, value) VALUES ('acked', ?) ON CONFLICT (name) DO UPDATE SET value = MAX(value, excluded.value) RETURNING value`, [seq]);
          }
        }),
    };

    return {
      shard: { id, read, write },
      outbox,
      stats: Effect.sync(() => ({ ...stats })),
      resetStats: Effect.sync(() => {
        Object.assign(stats, { reads: 0, writes: 0, queries: 0, rowsRead: 0, rowsWritten: 0, cacheHits: 0, cacheMisses: 0 });
      }),
      invalidate: Effect.sync(() => {
        cache.clear();
        cached = 0;
        oversized.clear();
      }),
    };
  });

/** The reverse index as tables of `database`. */
export const reverseIndex = (database: Database): Effect.Effect<ReverseIndex["Service"], StoreError> =>
  Effect.map(migrate(database), () => {
    const run = (query: string, ...bindings: ReadonlyArray<SqlValue>) => database.sql.exec(query, ...bindings).toArray();
    return ReverseIndex.of({
      lookup: (query: Lookup) =>
        Effect.gen(function* () {
          const where = ["subject_type = ?", "subject_id = ?", "subject_relation = ?"];
          const bindings: Array<SqlValue> = [query.subject.type, query.subject.id, query.subject.relation ?? ""];
          if (query.objectType !== undefined) {
            where.push("object_type = ?");
            bindings.push(query.objectType);
          }
          if (query.relation !== undefined) {
            where.push("relation = ?");
            bindings.push(query.relation);
          }
          bindings.push(query.limit);
          const rows = yield* attempt("index.lookup", () =>
            run(`SELECT object_type, object_id, relation FROM permissions_index WHERE ${Array.join(where, " AND ")} ORDER BY object_type, relation, object_id LIMIT ?`, ...bindings));
          const decoded = yield* decodeRows(IndexRow, rows, "index.lookup");
          return Array.map(decoded, (row): IndexEntry => ({ object: { type: row.object_type, id: row.object_id }, relation: row.relation }));
        }),
      deliver: (source, entries) =>
        attempt("index.deliver", () =>
          database.transactionSync(() => {
            const watermark = run(`SELECT seq FROM permissions_sources WHERE source = ?`, source)[0]?.["seq"];
            const mark = typeof watermark === "number" ? watermark : 0;
            const fresh = Array.sort(
              Array.filter(entries, (entry) => entry.seq > mark),
              (left: OutboxEntry, right: OutboxEntry) => (left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0),
            );
            // Runs of the same operation go in as one statement; the runs keep the order of the entries.
            const runs = Array.isReadonlyArrayNonEmpty(fresh) ? Array.groupWith(fresh, (left, right) => left.op === right.op) : [];
            for (const sameOp of runs) {
              for (const group of chunked(sameOp, 6)) {
                const rows = Array.flatMap(group, ({ tuple }) => [tuple.subject.type, tuple.subject.id, tuple.subject.relation ?? "", tuple.object.type, tuple.relation, tuple.object.id]);
                if (sameOp[0]?.op === "add") {
                  run(
                    `INSERT INTO permissions_index (subject_type, subject_id, subject_relation, object_type, relation, object_id) VALUES ${placeholders(group.length, 6)} ON CONFLICT DO NOTHING`,
                    ...rows,
                  );
                } else {
                  run(
                    `DELETE FROM permissions_index WHERE (subject_type, subject_id, subject_relation, object_type, relation, object_id) IN (VALUES ${placeholders(group.length, 6)})`,
                    ...rows,
                  );
                }
              }
            }
            const last = Array.last(fresh);
            if (Option.isSome(last)) {
              run(`INSERT INTO permissions_sources (source, seq) VALUES (?, ?) ON CONFLICT (source) DO UPDATE SET seq = excluded.seq`, source, last.value.seq);
            }
            return { applied: fresh.length, skipped: entries.length - fresh.length };
          })),
    });
  });
