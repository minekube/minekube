import { describe, expect, test } from "bun:test";
import { Array, Effect, Layer } from "effect";
import * as Engine from "../src/Engine.ts";
import * as Memory from "../src/Memory.ts";
import * as Sqlite from "../src/Sqlite.ts";
import { ReverseIndex } from "../src/ReverseIndex.ts";
import * as Outbox from "../src/Outbox.ts";
import { TupleStore } from "../src/TupleStore.ts";
import { bunDatabase } from "./BunDatabase.ts";
import { fails, is, matches, model } from "./support.ts";

/** One SQLite shard for every object, with its engine: the numbers the shard counts are what a Durable Object would be billed. */
const single = (options: Partial<Sqlite.ShardOptions> = {}) =>
  Effect.gen(function* () {
    const database = options.database ?? bunDatabase();
    const sqlite = yield* Sqlite.shard({ id: "play", ...options, database });
    const index = yield* Memory.reverseIndex;
    const engine = yield* Engine.make(model).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is the entry point of its shard
      Effect.provide([Layer.succeed(TupleStore, TupleStore.of({ shard: () => Effect.succeed(sqlite.shard) })), Layer.succeed(ReverseIndex, index)]),
    );
    return { engine, sqlite, database, index };
  });

const seed = [
  { object: "network:play", relation: "admin", subject: "user:alice" },
  { object: "network:play", relation: "member", subject: "user:bob" },
  { object: "network:play", relation: "organization", subject: "organization:acme" },
  { object: "organization:acme", relation: "owner", subject: "user:dave" },
  { object: "organization:acme", relation: "member", subject: "group:g#member" },
  { object: "group:g", relation: "member", subject: "user:eve" },
] as const;

describe("what a check costs in SQLite", () => {
  test("a cold check reads each object it visits once, a warm one reads no row", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single();
        yield* engine.write({ adds: seed });
        yield* sqlite.resetStats;
        // carol is nobody: the check goes to the network, its organization and the group.
        yield* is(engine.check("network:play", "member", "user:carol"), false);
        const cold = yield* sqlite.stats;
        // One query and one read call for each of the three objects, and only their rows: 3 + 2 + 1.
        expect(cold).toMatchObject({ reads: 3, queries: 3, rowsRead: 6, rowsWritten: 0, cacheHits: 0, cacheMisses: 3 });
        yield* sqlite.resetStats;
        yield* is(engine.check("network:play", "member", "user:carol"), false);
        yield* is(engine.check("network:play", "member", "user:eve"), true);
        yield* is(engine.check("network:play", "admin", "user:alice"), true);
        const warm = yield* sqlite.stats;
        expect(warm).toMatchObject({ queries: 0, rowsRead: 0, rowsWritten: 0, cacheMisses: 0 });
        expect(warm.cacheHits).toBeGreaterThan(0);
      }),
    ));

  test("a check that is answered by the first object reads only that one", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single({ cache: false });
        yield* engine.write({ adds: seed });
        yield* sqlite.resetStats;
        yield* is(engine.check("network:play", "admin", "user:alice"), true);
        yield* matches(sqlite.stats, { reads: 1, queries: 1, rowsRead: 1 });
      }),
    ));

  test("without a cache the one read of an object asks for only the relations the check can reach", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single({ cache: false });
        yield* engine.write({ adds: [...seed, ...Array.makeBy(20, (at) => ({ object: "network:play" as const, relation: "banned" as const, subject: `user:b${at}` as const }))] });
        yield* sqlite.resetStats;
        // member reads admin, member, organization of the network (3 rows), not its 20 bans.
        yield* is(engine.check("network:play", "member", "user:bob"), true);
        yield* matches(sqlite.stats, { reads: 1, queries: 1, rowsRead: 3 });
      }),
    ));

  test("a write keeps a cached object exact: the next check still reads nothing", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single();
        yield* engine.write({ adds: seed });
        yield* is(engine.check("network:play", "member", "user:carol"), false);
        yield* sqlite.resetStats;
        yield* engine.write({ adds: [{ object: "network:play", relation: "member", subject: "user:carol" }] });
        yield* is(engine.check("network:play", "member", "user:carol"), true);
        yield* engine.write({ deletes: [{ object: "network:play", relation: "member", subject: "user:carol" }] });
        yield* is(engine.check("network:play", "member", "user:carol"), false);
        const stats = yield* sqlite.stats;
        expect(stats.rowsRead).toBe(0);
        expect(stats.cacheMisses).toBe(0);
      }),
    ));
});

describe("what a write costs in SQLite", () => {
  test("a grant writes two rows: the tuple and its outbox entry, and a repeat writes none", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single();
        yield* sqlite.resetStats;
        yield* engine.write({ adds: [{ object: "network:play", relation: "admin", subject: "user:alice" }] });
        yield* matches(sqlite.stats, { writes: 1, queries: 2, rowsWritten: 2, rowsRead: 0 });
        yield* sqlite.resetStats;
        // Not cached yet: the insert runs and changes nothing, so there is no outbox entry.
        yield* engine.write({ adds: [{ object: "network:play", relation: "admin", subject: "user:alice" }] });
        yield* matches(sqlite.stats, { queries: 1, rowsWritten: 0 });
        // Once the object is cached, a repeat costs no statement at all.
        yield* is(engine.check("network:play", "admin", "user:alice"), true);
        yield* sqlite.resetStats;
        yield* engine.write({ adds: [{ object: "network:play", relation: "admin", subject: "user:alice" }] });
        yield* engine.write({ deletes: [{ object: "network:play", relation: "admin", subject: "user:nobody" }] });
        yield* matches(sqlite.stats, { queries: 0, rowsWritten: 0 });
      }),
    ));

  test("a batch is as few statements as the 100 parameters of a statement allow", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single();
        const many = (count: number) => Array.makeBy(count, (at) => ({ object: "network:play" as const, relation: "member" as const, subject: `user:u${at}` as const }));
        yield* sqlite.resetStats;
        yield* engine.write({ adds: many(10) });
        // One insert of the tuples, one of the outbox entries.
        yield* matches(sqlite.stats, { queries: 2, rowsWritten: 20 });
        yield* sqlite.resetStats;
        yield* engine.write({ adds: many(30).slice(10) });
        // 20 tuples at 16 a statement: 2; 20 entries at 12 a statement: 2.
        yield* matches(sqlite.stats, { queries: 4, rowsWritten: 40 });
        yield* sqlite.resetStats;
        yield* engine.write({ deletes: many(5) });
        yield* matches(sqlite.stats, { queries: 2, rowsWritten: 10 });
        yield* is(engine.read({ object: "network:play", limit: 100 }).pipe(Effect.map((page) => page.tuples.length)), 25);
      }),
    ));

  test("delivering the outbox deletes its entries and writes one row to remember them", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite, index } = yield* single();
        yield* engine.write({ adds: seed });
        yield* sqlite.resetStats;
        const delivered = yield* Outbox.drain({ outbox: sqlite.outbox }).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is the entry point of its shard
          Effect.provideService(ReverseIndex, index),
        );
        expect(delivered).toBe(6);
        // 6 entries deleted and one acknowledgement row.
        expect((yield* sqlite.stats).rowsWritten).toBe(7);
      }),
    ));

  test("the outbox numbers go on past a restart, even when everything was acknowledged", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const database = bunDatabase();
        const first = yield* single({ database });
        yield* first.engine.write({ adds: seed });
        yield* Outbox.drain({ outbox: first.sqlite.outbox }).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is the entry point of its shard
          Effect.provideService(ReverseIndex, first.index),
        );
        // The shard is made again over the same database: a Durable Object that woke up.
        const second = yield* single({ database });
        yield* second.engine.write({ adds: [{ object: "network:play", relation: "member", subject: "user:new" }] });
        const pending = yield* second.sqlite.outbox.pending(10);
        expect(Array.map(pending, (entry) => entry.seq)).toEqual([7]);
        // The index of the first life, which holds the watermark 6, takes it.
        yield* is(first.index.deliver("play", pending), { applied: 1, skipped: 0 });
      }),
    ));
});

describe("the cache", () => {
  test("is bounded: the least recently used object goes first", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single({ cache: { tuples: 5 } });
        yield* engine.write({
          adds: [
            ...Array.makeBy(3, (at) => ({ object: "group:a" as const, relation: "member" as const, subject: `user:u${at}` as const })),
            ...Array.makeBy(3, (at) => ({ object: "group:b" as const, relation: "member" as const, subject: `user:u${at}` as const })),
          ],
        });
        yield* is(engine.check("group:a", "member", "user:u0"), true);
        yield* is(engine.check("group:b", "member", "user:u0"), true);
        yield* sqlite.resetStats;
        // a was read first, and b did not fit beside it: a is out, b is in.
        yield* is(engine.check("group:b", "member", "user:u1"), true);
        yield* matches(sqlite.stats, { queries: 0, cacheHits: 1 });
        yield* is(engine.check("group:a", "member", "user:u1"), true);
        yield* matches(sqlite.stats, { queries: 1, cacheMisses: 1 });
      }),
    ));

  test("leaves an object too large for it to the queries of each read, which still answer as it would", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single({ cache: { objectTuples: 3 } });
        yield* engine.write({ adds: Array.makeBy(10, (at) => ({ object: "group:big" as const, relation: "member" as const, subject: `user:u${at}` as const })) });
        yield* sqlite.resetStats;
        yield* is(engine.check("group:big", "member", "user:u7"), true);
        yield* is(engine.check("group:big", "member", "user:nobody"), false);
        const stats = yield* sqlite.stats;
        expect(stats.cacheHits).toBe(0);
        // Each read is a query for the relation's rows (and the one attempt to fill the cache).
        expect(stats.queries).toBeGreaterThanOrEqual(2);
        yield* is(engine.read({ object: "group:big", limit: 4 }).pipe(Effect.map((page) => page.tuples.length)), 4);
      }),
    ));

  test("answers as the database does: pages, filters and order are the same", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cached = yield* single();
        const plain = yield* single({ cache: false });
        const adds = [
          ...Array.makeBy(7, (at) => ({ object: "network:play" as const, relation: "member" as const, subject: `user:u${at}` as const })),
          { object: "network:play" as const, relation: "admin" as const, subject: "group:g#member" as const },
          { object: "network:play" as const, relation: "member" as const, subject: "group:h#member" as const },
          { object: "network:play" as const, relation: "member" as const, subject: "user:*" as const },
        ];
        yield* cached.engine.write({ adds });
        yield* plain.engine.write({ adds });
        const queries = [
          { object: "network:play" },
          { object: "network:play", limit: 3 },
          { object: "network:play", relation: "member", limit: 4 },
          { object: "network:play", relation: "member", subject: "user:u3" },
          { object: "network:play", relation: "member", limit: 2, after: "member@user:u2" },
        ] as const;
        for (const query of queries) {
          // The first read fills the cache, the second is served from it.
          const expected = yield* plain.engine.read(query);
          yield* is(cached.engine.read(query), expected);
          yield* is(cached.engine.read(query), expected);
        }
      }),
    ));

  test("is dropped by invalidate, as a caller does after it rolled back a transaction a write joined", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const database = bunDatabase();
        const { engine, sqlite } = yield* single({ database, transactions: "joined" });
        yield* engine.write({ adds: [{ object: "network:play", relation: "member", subject: "user:alice" }] });
        yield* is(engine.check("network:play", "member", "user:alice"), true);
        database.sql.exec(`CREATE TABLE network_state (name TEXT PRIMARY KEY)`).toArray();
        // The network's own state and a tuple in one transaction, which then fails: neither stays.
        yield* Effect.try({
          try: () =>
            database.transactionSync(() => {
              database.sql.exec(`INSERT INTO network_state (name) VALUES ('play')`).toArray();
              // oxlint-disable-next-line effecttsgo/run-effect-inside-effect -- a Durable Object runs the shard's synchronous effect inside its own transactionSync
              Effect.runSync(engine.write({ adds: [{ object: "network:play", relation: "member", subject: "user:mallory" }] }));
              throw new Error("the network's own write failed");
            }),
          catch: (error) => String(error),
        }).pipe(Effect.flip);
        yield* sqlite.invalidate;
        yield* is(engine.check("network:play", "member", "user:mallory"), false);
        expect(database.sql.exec(`SELECT COUNT(*) AS count FROM network_state`).one().count).toBe(0);
        // The outbox holds no entry of the rolled back write.
        yield* is(sqlite.outbox.pending(10).pipe(Effect.map((entries) => entries.length)), 1);
        // And a joined write that commits is there.
        // oxlint-disable-next-line effecttsgo/run-effect-inside-effect -- a Durable Object runs the shard's synchronous effect inside its own transactionSync
        database.transactionSync(() => Effect.runSync(engine.write({ adds: [{ object: "network:play", relation: "member", subject: "user:carol" }] })));
        yield* is(engine.check("network:play", "member", "user:carol"), true);
      }),
    ));

  test("a write that fails changes nothing, in the database or the cache", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const database = bunDatabase();
        const { engine } = yield* single({ database });
        yield* engine.write({ adds: [{ object: "network:play", relation: "member", subject: "user:alice" }] });
        yield* is(engine.check("network:play", "member", "user:alice"), true);
        // The outbox table is gone: the tuple would be written, its entry cannot be, so the write is undone as a whole.
        database.sql.exec(`DROP TABLE permissions_outbox`).toArray();
        yield* fails(engine.write({ adds: [{ object: "network:play", relation: "member", subject: "user:bob" }], deletes: [{ object: "network:play", relation: "member", subject: "user:alice" }] }), { _tag: "StoreError" });
        yield* Sqlite.migrate(database);
        yield* is(engine.check("network:play", "member", "user:bob"), false);
        yield* is(engine.check("network:play", "member", "user:alice"), true);
      }),
    ));
});

describe("what a batch of checks costs", () => {
  test("checkMany reads an object once for all its questions", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, sqlite } = yield* single({ cache: false });
        yield* engine.write({ adds: seed });
        const users = ["alice", "bob", "carol", "dave", "eve"] as const;
        yield* sqlite.resetStats;
        for (const user of users) yield* engine.check("network:play", "member", `user:${user}`);
        const separately = yield* sqlite.stats;
        yield* sqlite.resetStats;
        const answers = yield* engine.checkMany(Array.map(users, (user) => engine.ask("network:play", "member", `user:${user}`)));
        const together = yield* sqlite.stats;
        expect(answers).toEqual([true, true, false, true, true]);
        // The network, its organization and the group: three objects, once.
        expect(together.reads).toBe(3);
        expect(separately.reads).toBeGreaterThan(together.reads * 3);
        expect(together.rowsRead).toBeLessThan(separately.rowsRead);
      }),
    ));

  test("checkMany of different relations and objects answers in order and holds each to the model", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* single();
        yield* engine.write({ adds: seed });
        yield* is(
          engine.checkMany([
            engine.ask("network:play", "admin", "user:alice"),
            engine.ask("network:play", "admin", "user:bob"),
            engine.ask("group:g", "member", "user:eve"),
            engine.ask("organization:acme", "member", "group:g#member"),
          ]),
          [true, false, true, true],
        );
        yield* fails(engine.untyped.checkMany([{ object: "network:play", relation: "nope", subject: "user:a" }]), { _tag: "ModelViolation" });
        yield* is(engine.checkMany([]), []);
      }),
    ));
});
