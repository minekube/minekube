import { describe, expect, test } from "bun:test";
import { Array, Effect, Order } from "effect";
import { boot, fails, is, memoryWorld, perNetwork, sqliteWorld } from "./support.ts";

const worlds = [
  ["memory", memoryWorld],
  ["sqlite", sqliteWorld],
] as const;

describe.each(worlds)("check over %s", (_name, makeWorld) => {
  test("a direct tuple, and only for its subject", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({ adds: [{ object: "network:play", relation: "banned", subject: "user:mallory" }] });
        yield* is(engine.check("network:play", "banned", "user:mallory"), true);
        yield* is(engine.check("network:play", "banned", "user:alice"), false);
        yield* is(engine.check("network:other", "banned", "user:mallory"), false);
      }),
    ));

  test("computed: admin implies member, not the other way", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "admin", subject: "user:alice" },
            { object: "network:play", relation: "member", subject: "user:bob" },
          ],
        });
        yield* is(engine.check("network:play", "member", "user:alice"), true);
        yield* is(engine.check("network:play", "member", "user:bob"), true);
        yield* is(engine.check("network:play", "admin", "user:bob"), false);
      }),
    ));

  test("usersets, nested", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "group:staff", relation: "member", subject: "user:carol" },
            { object: "group:everyone", relation: "member", subject: "group:staff#member" },
            { object: "network:play", relation: "admin", subject: "group:everyone#member" },
          ],
        });
        yield* is(engine.check("network:play", "admin", "user:carol"), true);
        yield* is(engine.check("network:play", "admin", "user:dave"), false);
        // The userset itself is asked about: staff is a member of everyone, so it is an admin.
        yield* is(engine.check("network:play", "admin", "group:staff#member"), true);
        yield* is(engine.check("network:play", "admin", "group:other#member"), false);
      }),
    ));

  test("through: a network's members include its organization's", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "organization", subject: "organization:acme" },
            { object: "organization:acme", relation: "owner", subject: "user:erin" },
            { object: "organization:acme", relation: "member", subject: "group:devs#member" },
            { object: "group:devs", relation: "member", subject: "user:frank" },
          ],
        });
        yield* is(engine.check("network:play", "member", "user:erin"), true);
        yield* is(engine.check("network:play", "member", "user:frank"), true);
        yield* is(engine.check("network:play", "admin", "user:erin"), false);
        yield* is(engine.check("network:lobby", "member", "user:erin"), false);
      }),
    ));

  test("a wildcard is everyone of its type, but not usersets of it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({ adds: [{ object: "network:open", relation: "member", subject: "user:*" }] });
        yield* is(engine.check("network:open", "member", "user:anyone"), true);
        yield* is(engine.check("network:open", "member", "group:staff#member"), false);
        yield* is(engine.check("network:closed", "member", "user:anyone"), false);
        yield* is(engine.check("network:open", "admin", "user:anyone"), false);
      }),
    ));

  test("exclusion: members who are not banned", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "member", subject: "user:gina" },
            { object: "network:play", relation: "member", subject: "user:hank" },
            { object: "network:play", relation: "banned", subject: "user:hank" },
          ],
        });
        yield* is(engine.check("network:play", "can_join", "user:gina"), true);
        yield* is(engine.check("network:play", "can_join", "user:hank"), false);
        yield* is(engine.check("network:play", "can_join", "user:nobody"), false);
      }),
    ));

  test("intersection: both sides", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "member", subject: "user:ivy" },
            { object: "network:play", relation: "member", subject: "user:jay" },
            { object: "network:play", relation: "ranked", subject: "user:jay" },
            { object: "network:play", relation: "ranked", subject: "user:kim" },
          ],
        });
        yield* is(engine.check("network:play", "ranked", "user:jay"), true);
        yield* is(engine.check("network:play", "ranked", "user:ivy"), false);
        yield* is(engine.check("network:play", "ranked", "user:kim"), false);
      }),
    ));

  test("a cycle holds for nobody by that path and ends", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "group:a", relation: "member", subject: "group:b#member" },
            { object: "group:b", relation: "member", subject: "group:a#member" },
            { object: "group:b", relation: "member", subject: "user:lee" },
          ],
        });
        yield* is(engine.check("group:a", "member", "user:lee"), true);
        yield* is(engine.check("group:b", "member", "user:lee"), true);
        yield* is(engine.check("group:a", "member", "user:nobody"), false);
        yield* is(engine.check("group:b", "member", "user:nobody"), false);
      }),
    ));

  test("a chain deeper than maxDepth is refused, not answered false", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const links = Array.makeBy(12, (at) => ({ object: `group:g${at}` as const, relation: "member" as const, subject: `group:g${at + 1}#member` as const }));
        const tuples = [...links, { object: "group:g12" as const, relation: "member" as const, subject: "user:deep" as const }];
        const shallow = yield* boot({ makeWorld, limits: { maxDepth: 5 } });
        yield* shallow.engine.write({ adds: tuples });
        yield* fails(shallow.engine.check("group:g0", "member", "user:deep"), { _tag: "LimitExceeded", bound: "depth", max: 5 });
        // Near enough, it is answered.
        yield* is(shallow.engine.check("group:g9", "member", "user:deep"), true);
        const deep = yield* boot({ makeWorld, limits: { maxDepth: 25 } });
        yield* deep.engine.write({ adds: tuples });
        yield* is(deep.engine.check("group:g0", "member", "user:deep"), true);
      }),
    ));

  test("a call is bounded in store reads", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld, limits: { maxReads: 2 } });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "organization", subject: "organization:acme" },
            { object: "organization:acme", relation: "member", subject: "group:devs#member" },
          ],
        });
        const error = yield* Effect.flip(engine.check("network:play", "member", "user:nobody"));
        expect(error).toMatchObject({ _tag: "LimitExceeded", bound: "reads", max: 2 });
      }),
    ));

  test("an allow in one branch is not hidden by a branch that failed", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld, limits: { maxDepth: 2 } });
        // The userset chain is deeper than the bound; the direct tuple on the same relation settles it.
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "member", subject: "user:mo" },
            { object: "network:play", relation: "member", subject: "group:g0#member" },
            { object: "group:g0", relation: "member", subject: "group:g1#member" },
            { object: "group:g1", relation: "member", subject: "group:g2#member" },
          ],
        });
        yield* is(engine.check("network:play", "member", "user:mo"), true);
        const error = yield* Effect.flip(engine.check("network:play", "member", "user:other"));
        expect(error._tag).toBe("LimitExceeded");
      }),
    ));

  test("an unknown subject type or relation is the caller's error when it arrives as text", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* fails(engine.untyped.check("network:play", "nope", "user:alice"), { _tag: "ModelViolation" });
        yield* fails(engine.untyped.check("planet:earth", "member", "user:alice"), { _tag: "ModelViolation" });
        yield* fails(engine.untyped.check("network:play", "member", "alien:zed"), { _tag: "ModelViolation" });
        yield* fails(engine.untyped.check("network:play", "member", "user:*"), { _tag: "ModelViolation" });
        yield* fails(engine.untyped.check("network play", "member", "user:alice"), { _tag: "InvalidReference" });
        yield* fails(engine.untyped.check("network:play", "member", "user:"), { _tag: "InvalidReference" });
      }),
    ));
});

describe.each(worlds)("short-circuit over %s", (_name, makeWorld) => {
  test("the first allow ends the rest: few reads although many usersets could be asked", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        let reads = 0;
        const { engine } = yield* boot({ makeWorld, limits: { concurrency: 1 }, onRead: () => { reads += 1; } });
        const groups = Array.makeBy(40, (at) => `group:g${at}` as const);
        yield* engine.write({ adds: Array.map(groups, (object) => ({ object: "network:play" as const, relation: "admin" as const, subject: `${object}#member` as const })) });
        yield* engine.write({ adds: [{ object: "group:g0", relation: "member", subject: "user:first" }] });
        reads = 0;
        yield* is(engine.check("network:play", "admin", "user:first"), true);
        const allowed = reads;
        reads = 0;
        yield* is(engine.check("network:play", "admin", "user:nobody"), false);
        const denied = reads;
        // A deny reads every group (a point read each, and the usersets); the allow stops at the first that holds the user.
        expect(denied).toBeGreaterThan(40);
        expect(allowed).toBeLessThan(10);
      }),
    ));
});

describe.each(worlds)("write and read over %s", (_name, makeWorld) => {
  test("a write is idempotent and says what changed", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        const tuple = { object: "network:play", relation: "admin", subject: "user:alice" } as const;
        yield* is(engine.write({ adds: [tuple, tuple] }), { added: 1, removed: 0 });
        yield* is(engine.write({ adds: [tuple] }), { added: 0, removed: 0 });
        yield* is(engine.write({ deletes: [tuple] }), { added: 0, removed: 1 });
        yield* is(engine.write({ deletes: [tuple] }), { added: 0, removed: 0 });
        yield* is(engine.check("network:play", "admin", "user:alice"), false);
      }),
    ));

  test("a write is held to the model, as text", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        const refused = (adds: ReadonlyArray<{ object: string; relation: string; subject: string }>) => engine.untyped.write({ adds });
        // A relation made of others takes no tuples.
        yield* fails(refused([{ object: "network:play", relation: "can_join", subject: "user:a" }]), { _tag: "ModelViolation" });
        // A subject type the relation does not list.
        yield* fails(refused([{ object: "network:play", relation: "banned", subject: "group:g#member" }]), { _tag: "ModelViolation" });
        yield* fails(refused([{ object: "network:play", relation: "banned", subject: "user:*" }]), { _tag: "ModelViolation" });
        yield* fails(refused([{ object: "network:play", relation: "organization", subject: "user:a" }]), { _tag: "ModelViolation" });
        // A userset of the wrong relation, an unknown type or relation.
        yield* fails(refused([{ object: "network:play", relation: "admin", subject: "group:g#owner" }]), { _tag: "ModelViolation" });
        yield* fails(refused([{ object: "network:play", relation: "nope", subject: "user:a" }]), { _tag: "ModelViolation" });
        yield* fails(refused([{ object: "planet:earth", relation: "member", subject: "user:a" }]), { _tag: "ModelViolation" });
        // Not ids at all.
        yield* fails(refused([{ object: "network", relation: "admin", subject: "user:a" }]), { _tag: "InvalidReference" });
        yield* fails(refused([{ object: "network:play", relation: "Admin", subject: "user:a" }]), { _tag: "InvalidReference" });
        yield* fails(refused([{ object: "network:play", relation: "admin", subject: "user:a b" }]), { _tag: "InvalidReference" });
        // Nothing of a refused write is kept.
        yield* is(engine.read({ object: "network:play" }), { tuples: [] });
      }),
    ));

  test("a tuple the model no longer allows can still be deleted", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        // Written when the model had it, as text a stale deploy may still carry: delete is held only to the shapes.
        yield* is(engine.untyped.write({ deletes: [{ object: "network:play", relation: "gone", subject: "user:a" }] }), { added: 0, removed: 0 });
      }),
    ));

  test("a tuple both added and deleted, and too many, are refused", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld, limits: { maxWrites: 3 } });
        const tuple = { object: "network:play", relation: "admin", subject: "user:alice" } as const;
        yield* fails(engine.write({ adds: [tuple], deletes: [tuple] }), { _tag: "ModelViolation" });
        const many = Array.makeBy(4, (at) => ({ object: "network:play", relation: "admin", subject: `user:u${at}` }) as const);
        yield* fails(engine.write({ adds: many }), { _tag: "LimitExceeded", bound: "writes", max: 3 });
      }),
    ));

  test("read pages through an object's tuples in order", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        const users = ["u1", "u2", "u3", "u4", "u5"] as const;
        yield* engine.write({
          adds: [
            ...Array.map(users, (user) => ({ object: "network:play" as const, relation: "member" as const, subject: `user:${user}` as const })),
            { object: "network:play", relation: "admin", subject: "group:staff#member" },
          ],
        });
        const first = yield* engine.read({ object: "network:play", limit: 2 });
        expect(Array.map(first.tuples, (tuple) => `${tuple.relation}@${tuple.subject}`)).toEqual(["admin@group:staff#member", "member@user:u1"]);
        expect(first.next).toBe("member@user:u1");
        const second = yield* engine.read({ object: "network:play", limit: 2, ...(first.next === undefined ? {} : { after: first.next }) });
        expect(Array.map(second.tuples, (tuple) => tuple.subject)).toEqual(["user:u2", "user:u3"]);
        const last = yield* engine.read({ object: "network:play", limit: 10, ...(second.next === undefined ? {} : { after: second.next }) });
        expect(Array.map(last.tuples, (tuple) => tuple.subject)).toEqual(["user:u4", "user:u5"]);
        expect(last.next).toBeUndefined();
        const filtered = yield* engine.read({ object: "network:play", relation: "member", subject: "user:u3" });
        expect(filtered.tuples).toEqual([{ object: "network:play", relation: "member", subject: "user:u3" }]);
        yield* fails(engine.read({ object: "network:play", after: "garbage" }), { _tag: "InvalidReference" });
      }),
    ));
});

describe.each(worlds)("one shard per network over %s", (_name, makeWorld) => {
  test("objects are kept by their owner and a check reads across owners", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, world } = yield* boot({ makeWorld, owner: perNetwork });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "organization", subject: "organization:acme" },
            { object: "network:lobby", relation: "admin", subject: "user:ann" },
            { object: "organization:acme", relation: "owner", subject: "user:ann" },
            { object: "group:g", relation: "member", subject: "user:ann" },
          ],
        });
        const shards = yield* world.shards;
        expect(Array.sort(Array.map(shards, ({ shard }) => shard.id), Order.String)).toEqual(["network:lobby", "network:play", "other:group", "other:organization"]);
        yield* is(engine.check("network:play", "member", "user:ann"), true);
        yield* is(engine.check("network:lobby", "member", "user:ann"), true);
        yield* is(engine.check("network:play", "admin", "user:ann"), false);
      }),
    ));
});
