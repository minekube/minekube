import { describe, expect, test } from "bun:test";
import { Array, Effect } from "effect";
import { boot, fails, is, memoryWorld, perNetwork, sqliteWorld } from "./support.ts";

const worlds = [
  ["memory", memoryWorld],
  ["sqlite", sqliteWorld],
] as const;

/** What a verified token becomes: the rule of a CI that matched its subject. */
const token = [{ object: "oidc_rule:gh-minekube", relation: "match", subject: "principal:repo-minekube-main" }] as const;

describe.each(worlds)("contextual tuples over %s", (_name, makeWorld) => {
  test("hold for the call they are given to, through stored tuples that name them", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld, owner: perNetwork });
        // The stored tuples are exact: the network trusts the rule, not the subject.
        yield* engine.write({ adds: [{ object: "network:play", relation: "deployer", subject: "oidc_rule:gh-minekube#match" }] });
        yield* is(engine.check("network:play", "deployer", "principal:repo-minekube-main"), false);
        yield* is(engine.check("network:play", "deployer", "principal:repo-minekube-main", { contextual: token }), true);
        yield* is(engine.check("network:play", "deployer", "principal:someone-else", { contextual: token }), false);
        yield* is(engine.check("network:lobby", "deployer", "principal:repo-minekube-main", { contextual: token }), false);
        // And the next call, without them, is as before.
        yield* is(engine.check("network:play", "deployer", "principal:repo-minekube-main"), false);
      }),
    ));

  test("take part like stored tuples of the objects they name: groups, parents, and the object's own relations", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld, owner: perNetwork });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "organization", subject: "organization:acme" },
            { object: "organization:acme", relation: "member", subject: "group:devs#member" },
          ],
        });
        yield* is(engine.check("network:play", "member", "user:zoe"), false);
        // A group membership.
        yield* is(engine.check("network:play", "member", "user:zoe", { contextual: [{ object: "group:devs", relation: "member", subject: "user:zoe" }] }), true);
        // A tuple on the object itself, which deny-side relations see too.
        yield* is(engine.check("network:play", "can_join", "user:zoe", { contextual: [{ object: "network:play", relation: "member", subject: "user:zoe" }] }), true);
        yield* is(
          engine.check("network:play", "can_join", "user:zoe", {
            contextual: [
              { object: "network:play", relation: "member", subject: "user:zoe" },
              { object: "network:play", relation: "banned", subject: "user:zoe" },
            ],
          }),
          false,
        );
        // A parent the network does not have in the store.
        yield* is(
          engine.check("network:lobby", "member", "user:zoe", {
            contextual: [
              { object: "network:lobby", relation: "organization", subject: "organization:acme" },
              { object: "group:devs", relation: "member", subject: "user:zoe" },
            ],
          }),
          true,
        );
      }),
    ));

  test("are held to the model like stored ones", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine } = yield* boot({ makeWorld });
        yield* fails(
          engine.untyped.check("network:play", "member", "user:a", { contextual: [{ object: "network:play", relation: "can_join", subject: "user:a" }] }),
          { _tag: "ModelViolation" },
        );
        yield* fails(
          engine.untyped.check("network:play", "member", "user:a", { contextual: [{ object: "network:play", relation: "banned", subject: "group:g#member" }] }),
          { _tag: "ModelViolation" },
        );
        yield* fails(engine.untyped.check("network:play", "member", "user:a", { contextual: [{ object: "network", relation: "banned", subject: "user:a" }] }), { _tag: "InvalidReference" });
      }),
    ));

  test("never reach a shard or an outbox, and cost no reads", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        let reads = 0;
        const { engine, world } = yield* boot({ makeWorld, owner: perNetwork, onRead: () => { reads += 1; } });
        yield* engine.write({ adds: [{ object: "network:play", relation: "deployer", subject: "oidc_rule:gh-minekube#match" }] });
        yield* world.drain;
        reads = 0;
        yield* is(engine.check("network:play", "deployer", "principal:repo-minekube-main", { contextual: token }), true);
        yield* is(engine.listObjects("network", "deployer", "principal:repo-minekube-main", { contextual: token }), ["network:play"]);
        yield* is(engine.listSubjects("oidc_rule:gh-minekube", "match", "principal", { contextual: token }), ["principal:repo-minekube-main"]);
        // The shards hold only what was written, the contextual tuple is in none of them.
        yield* is(engine.read({ object: "oidc_rule:gh-minekube" }), { tuples: [] });
        const shards = yield* world.shards;
        const pending = yield* Effect.forEach(shards, ({ outbox }) => outbox.pending(100), { concurrency: 1 });
        // Everything was delivered by the drain, and nothing written since: nothing contextual was queued.
        expect(Array.flatten(pending)).toEqual([]);
        // They add no read: the object is read once, for its stored tuples, with them or without.
        reads = 0;
        yield* is(engine.check("oidc_rule:gh-minekube", "match", "principal:repo-minekube-main", { contextual: token }), true);
        const withContext = reads;
        reads = 0;
        yield* is(engine.check("oidc_rule:gh-minekube", "match", "principal:repo-minekube-main"), false);
        expect([withContext, reads]).toEqual([1, 1]);
      }),
    ));

  test("are found by listObjects through the index and by listSubjects through the object", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { engine, world } = yield* boot({ makeWorld });
        yield* engine.write({
          adds: [
            { object: "network:play", relation: "member", subject: "group:devs#member" },
            { object: "network:lobby", relation: "banned", subject: "user:zoe" },
            { object: "network:lobby", relation: "member", subject: "user:zoe" },
          ],
        });
        yield* world.drain;
        const devs = { contextual: [{ object: "group:devs", relation: "member", subject: "user:zoe" }] } as const;
        // Through the group the index knows as a subject of play.
        yield* is(engine.listObjects("network", "member", "user:zoe", devs), ["network:lobby", "network:play"]);
        yield* is(engine.listObjects("network", "member", "user:zoe"), ["network:lobby"]);
        yield* is(engine.listSubjects("network:play", "member", "user", devs), ["user:zoe"]);
        yield* is(engine.listSubjects("network:play", "member", "user"), []);
      }),
    ));
});
