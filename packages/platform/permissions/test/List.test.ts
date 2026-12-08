import { describe, test } from "bun:test";
import { Array, Effect } from "effect";
import { boot, fails, is, memoryWorld, perNetwork, sqliteWorld } from "./support.ts";

const worlds = [
  ["memory", memoryWorld],
  ["sqlite", sqliteWorld],
] as const;

describe.each(worlds)("listObjects over %s", (_name, makeWorld) => {
  test("every way a relation is reached: direct, computed, through, nested usersets, wildcard", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, world } = yield* boot({ makeWorld, owner: perNetwork });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "admin", subject: "user:alice" },
            { object: "network:lobby", relation: "organization", subject: "organization:acme" },
            { object: "organization:acme", relation: "owner", subject: "user:alice" },
            { object: "network:arena", relation: "member", subject: "group:staff#member" },
            { object: "group:staff", relation: "member", subject: "group:interns#member" },
            { object: "group:interns", relation: "member", subject: "user:alice" },
            { object: "network:open", relation: "member", subject: "user:*" },
            { object: "network:other", relation: "member", subject: "user:bob" },
          ],
        });
        yield* world.drain;
        yield* is(engine.listObjects("network", "member", "user:alice"), ["network:arena", "network:lobby", "network:open", "network:play"]);
        yield* is(engine.listObjects("network", "admin", "user:alice"), ["network:play"]);
        yield* is(engine.listObjects("network", "member", "user:bob"), ["network:open", "network:other"]);
        yield* is(engine.listObjects("network", "member", "user:nobody"), ["network:open"]);
        yield* is(engine.listObjects("organization", "member", "user:alice"), ["organization:acme"]);
        // A userset as the subject: staff's members are members of arena.
        yield* is(engine.listObjects("network", "member", "group:staff#member"), ["network:arena"]);
        yield* is(engine.listObjects("network", "member", "group:interns#member"), ["network:arena"]);
      }),
    ));

  test("a grant is listed once the outbox was delivered, a revoke at once", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, world } = yield* boot({ makeWorld, owner: perNetwork });
        yield* engine.write({ adds: [{ object: "network:play", relation: "admin", subject: "user:alice" }] });
        // The index has received nothing yet: the shards know, the index does not.
        yield* is(engine.listObjects("network", "admin", "user:alice"), []);
        yield* is(engine.check("network:play", "admin", "user:alice"), true);
        yield* world.drain;
        yield* is(engine.listObjects("network", "admin", "user:alice"), ["network:play"]);
        // Revoked: the index still names it until it is delivered, the check of every candidate drops it.
        yield* engine.write({ deletes: [{ object: "network:play", relation: "admin", subject: "user:alice" }] });
        yield* is(engine.listObjects("network", "admin", "user:alice"), []);
        yield* is(engine.listObjects("network", "member", "user:alice"), []);
        yield* world.drain;
        yield* is(engine.listObjects("network", "admin", "user:alice"), []);
      }),
    ));

  test("exclusion and intersection are decided by the check of each candidate", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, world } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "network:a", relation: "member", subject: "user:cy" },
            { object: "network:b", relation: "member", subject: "user:cy" },
            { object: "network:b", relation: "banned", subject: "user:cy" },
            { object: "network:a", relation: "ranked", subject: "user:cy" },
            { object: "network:c", relation: "ranked", subject: "user:cy" },
          ],
        });
        yield* world.drain;
        yield* is(engine.listObjects("network", "can_join", "user:cy"), ["network:a"]);
        yield* is(engine.listObjects("network", "ranked", "user:cy"), ["network:a"]);
      }),
    ));

  test("a cycle in the tuples ends", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, world } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "group:a", relation: "member", subject: "group:b#member" },
            { object: "group:b", relation: "member", subject: "group:a#member" },
            { object: "group:b", relation: "member", subject: "user:di" },
            { object: "network:x", relation: "admin", subject: "group:a#member" },
          ],
        });
        yield* world.drain;
        yield* is(engine.listObjects("group", "member", "user:di"), ["group:a", "group:b"]);
        yield* is(engine.listObjects("network", "admin", "user:di"), ["network:x"]);
      }),
    ));

  test("more than maxResults is refused", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, world } = yield* boot({ makeWorld, limits: { maxResults: 3 } });
        yield* engine.write({ adds: Array.makeBy(4, (at) => ({ object: `network:n${at}` as const, relation: "member" as const, subject: "user:ed" as const })) });
        yield* world.drain;
        yield* fails(engine.listObjects("network", "member", "user:ed"), { _tag: "LimitExceeded", bound: "results", max: 3 });
      }),
    ));
});

describe.each(worlds)("listSubjects over %s", (_name, makeWorld) => {
  test("who has a relation, through every way it is reached", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld, owner: perNetwork });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "admin", subject: "user:alice" },
            { object: "network:play", relation: "member", subject: "group:staff#member" },
            { object: "network:play", relation: "organization", subject: "organization:acme" },
            { object: "organization:acme", relation: "owner", subject: "user:erin" },
            { object: "group:staff", relation: "member", subject: "user:bob" },
            { object: "group:staff", relation: "member", subject: "group:interns#member" },
            { object: "group:interns", relation: "member", subject: "user:carol" },
          ],
        });
        yield* is(engine.listSubjects("network:play", "member", "user"), ["user:alice", "user:bob", "user:carol", "user:erin"]);
        yield* is(engine.listSubjects("network:play", "admin", "user"), ["user:alice"]);
        yield* is(engine.listSubjects("group:staff", "member", "user"), ["user:bob", "user:carol"]);
      }),
    ));

  test("everyone of a type is listed as the wildcard", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "network:open", relation: "member", subject: "user:*" },
            { object: "network:open", relation: "admin", subject: "user:alice" },
          ],
        });
        yield* is(engine.listSubjects("network:open", "member", "user"), ["user:*", "user:alice"]);
      }),
    ));

  test("an exclusion and an intersection are confirmed by a check of each subject", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "member", subject: "user:gina" },
            { object: "network:play", relation: "member", subject: "user:hank" },
            { object: "network:play", relation: "banned", subject: "user:hank" },
            { object: "network:play", relation: "ranked", subject: "user:gina" },
            { object: "network:play", relation: "ranked", subject: "user:zed" },
          ],
        });
        yield* is(engine.listSubjects("network:play", "can_join", "user"), ["user:gina"]);
        yield* is(engine.listSubjects("network:play", "ranked", "user"), ["user:gina"]);
      }),
    ));

  test("a cycle in the tuples ends", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "group:a", relation: "member", subject: "group:b#member" },
            { object: "group:b", relation: "member", subject: "group:a#member" },
            { object: "group:b", relation: "member", subject: "user:di" },
          ],
        });
        yield* is(engine.listSubjects("group:a", "member", "user"), ["user:di"]);
      }),
    ));
});
