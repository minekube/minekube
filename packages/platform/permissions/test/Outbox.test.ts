import { describe, expect, test } from "bun:test";
import { Array, Effect } from "effect";
import * as Memory from "../src/Memory.ts";
import * as Outbox from "../src/Outbox.ts";
import { ReverseIndex } from "../src/ReverseIndex.ts";
import * as Sqlite from "../src/Sqlite.ts";
import type { Changes, Tuple } from "../src/Tuple.ts";
import type { Shard } from "../src/TupleStore.ts";
import { bunDatabase } from "./BunDatabase.ts";
import { is } from "./support.ts";

const tuple = (type: string, id: string, relation: string, user: string): Tuple => ({ object: { type, id }, relation, subject: { type: "user", id: user } });

const storages = [
  [
    "memory",
    Effect.gen(function* () {
      return { owner: yield* Memory.shard("play"), index: yield* Memory.reverseIndex };
    }),
  ],
  [
    "sqlite",
    Effect.gen(function* () {
      const sqlite = yield* Sqlite.shard({ database: bunDatabase(), id: "play" });
      return { owner: sqlite, index: yield* Sqlite.reverseIndex(bunDatabase()) };
    }).pipe(Effect.orDie),
  ],
] as const;

const changes = (adds: ReadonlyArray<Tuple>, deletes: ReadonlyArray<Tuple> = []): Changes => ({ adds, deletes });

const write = (shard: Shard, adds: ReadonlyArray<Tuple>, deletes: ReadonlyArray<Tuple> = []) => shard.write(changes(adds, deletes));

describe.each(storages)("the outbox of a shard over %s", (_name, storage) => {
  test("records each change once, in order, and nothing for a write that changed nothing", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { owner } = yield* storage;
        const alice = tuple("network", "play", "admin", "alice");
        const bob = tuple("network", "play", "member", "bob");
        yield* write(owner.shard, [alice, bob]);
        yield* write(owner.shard, [alice]);
        yield* write(owner.shard, [], [tuple("network", "play", "member", "nobody")]);
        yield* write(owner.shard, [], [alice]);
        const entries = yield* owner.outbox.pending(100);
        expect(Array.map(entries, (entry) => `${entry.seq}:${entry.op}:${entry.tuple.relation}@${entry.tuple.subject.id}`)).toEqual([
          "1:add:admin@alice",
          "2:add:member@bob",
          "3:delete:admin@alice",
        ]);
        expect(owner.outbox.source).toBe("play");
      }),
    ));

  test("is delivered to the index, which lists by subject, and then is empty", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { owner, index } = yield* storage;
        yield* write(owner.shard, [tuple("network", "play", "admin", "alice"), tuple("network", "lobby", "member", "alice"), tuple("network", "play", "member", "bob")]);
        const delivered = yield* Outbox.drain({ outbox: owner.outbox, batch: 2 }).pipe(Effect.provideService(ReverseIndex, index));
        expect(delivered).toBe(3);
        yield* is(owner.outbox.pending(100), []);
        yield* is(index.lookup({ subject: { type: "user", id: "alice" }, limit: 10 }), [
          { object: { type: "network", id: "play" }, relation: "admin" },
          { object: { type: "network", id: "lobby" }, relation: "member" },
        ]);
        yield* is(index.lookup({ subject: { type: "user", id: "alice" }, objectType: "network", relation: "admin", limit: 10 }), [{ object: { type: "network", id: "play" }, relation: "admin" }]);
        const again = yield* Outbox.drain({ outbox: owner.outbox }).pipe(Effect.provideService(ReverseIndex, index));
        expect(again).toBe(0);
      }),
    ));

  test("is applied once however often it is delivered", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { owner, index } = yield* storage;
        const alice = tuple("network", "play", "admin", "alice");
        yield* write(owner.shard, [alice, tuple("network", "play", "member", "bob")]);
        yield* write(owner.shard, [], [alice]);
        const entries = yield* owner.outbox.pending(100);
        yield* is(index.deliver("play", entries), { applied: 3, skipped: 0 });
        const afterOnce = yield* index.lookup({ subject: { type: "user", id: "alice" }, limit: 10 });
        // The same delivery again, and a delivery that overlaps what was applied: nothing changes.
        yield* is(index.deliver("play", entries), { applied: 0, skipped: 3 });
        yield* is(index.deliver("play", Array.take(entries, 1)), { applied: 0, skipped: 1 });
        yield* is(index.lookup({ subject: { type: "user", id: "alice" }, limit: 10 }), afterOnce);
        // The add of alice then her delete, replayed, does not bring her back.
        expect(afterOnce).toEqual([]);
        yield* is(index.lookup({ subject: { type: "user", id: "bob" }, limit: 10 }), [{ object: { type: "network", id: "play" }, relation: "member" }]);
      }),
    ));

  test("survives a crash between delivering and acknowledging", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { owner, index } = yield* storage;
        yield* write(owner.shard, [tuple("network", "play", "admin", "alice")]);
        const entries = yield* owner.outbox.pending(100);
        // Delivered, but the shard died before it acknowledged.
        yield* index.deliver("play", entries);
        yield* write(owner.shard, [tuple("network", "play", "admin", "carol")]);
        // On the next drain the delivered entry is sent again and skipped, the new one applied.
        const delivered = yield* Outbox.drain({ outbox: owner.outbox }).pipe(Effect.provideService(ReverseIndex, index));
        expect(delivered).toBe(2);
        yield* is(index.lookup({ subject: { type: "user", id: "alice" }, limit: 10 }), [{ object: { type: "network", id: "play" }, relation: "admin" }]);
        yield* is(index.lookup({ subject: { type: "user", id: "carol" }, limit: 10 }), [{ object: { type: "network", id: "play" }, relation: "admin" }]);
        yield* is(owner.outbox.pending(100), []);
      }),
    ));

  test("keeps its sources apart: each has its own watermark", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { owner, index } = yield* storage;
        yield* write(owner.shard, [tuple("network", "play", "admin", "alice")]);
        const entries = yield* owner.outbox.pending(100);
        yield* is(index.deliver("play", entries), { applied: 1, skipped: 0 });
        // Another shard also numbers from 1: its entry is its own.
        yield* is(index.deliver("lobby", entries), { applied: 1, skipped: 0 });
        yield* is(index.deliver("lobby", entries), { applied: 0, skipped: 1 });
      }),
    ));

  test("a tuple deleted and added again is in the index once", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { owner, index } = yield* storage;
        const alice = tuple("network", "play", "admin", "alice");
        yield* write(owner.shard, [alice]);
        yield* write(owner.shard, [], [alice]);
        yield* write(owner.shard, [alice]);
        yield* Outbox.drain({ outbox: owner.outbox }).pipe(Effect.provideService(ReverseIndex, index));
        yield* is(index.lookup({ subject: { type: "user", id: "alice" }, limit: 10 }), [{ object: { type: "network", id: "play" }, relation: "admin" }]);
      }),
    ));
});
