import { describe, expect, test } from "bun:test";
import { Array, Effect, Option, Order } from "effect";
import * as Model from "../src/Model.ts";
import { model } from "./support.ts";
import type * as Engine from "../src/Engine.ts";
import type { Minekube } from "./support.ts";

describe("the model", () => {
  test("knows which relations take tuples, and what", () => {
    const refusal = (type: string, relation: string, subject: { type: string; id: string; relation?: string }) => Option.getOrUndefined(model.refusal(type, relation, subject));
    expect(refusal("network", "admin", { type: "user", id: "a" })).toBeUndefined();
    expect(refusal("network", "admin", { type: "group", id: "g", relation: "member" })).toBeUndefined();
    expect(refusal("network", "member", { type: "user", id: "*" })).toBeUndefined();
    expect(refusal("network", "admin", { type: "user", id: "*" })).toContain("does not take user:*");
    expect(refusal("network", "can_join", { type: "user", id: "a" })).toContain("takes no tuples");
    expect(refusal("network", "nope", { type: "user", id: "a" })).toContain("no relation nope");
    expect(refusal("planet", "member", { type: "user", id: "a" })).toContain("no type of the model");
  });

  test("knows the relations whose tuples one visit of an object reads", () => {
    expect(model.readsOf("network", "admin")).toEqual(["admin"]);
    // admin (computed), member (direct), organization (the tupleset of through).
    expect(model.readsOf("network", "member")).toEqual(["admin", "member", "organization"]);
    expect(model.readsOf("network", "can_join")).toEqual(["admin", "banned", "member", "organization"]);
    expect(model.readsOf("group", "member")).toEqual(["member"]);
    expect(model.readsOf("planet", "member")).toEqual([]);
  });

  test("knows what is made of what, for the reverse expansion", () => {
    expect(Array.sort(Array.map(model.computedBy("network", "admin"), (dependent) => dependent.relation), Order.String)).toEqual(["deployer", "member"]);
    expect(model.throughBy("organization", "member")).toEqual([{ type: "network", relation: "member", via: "organization" }]);
    expect(model.throughBy("network", "member")).toEqual([]);
  });
});

/**
 * What the model does not allow does not compile: each line here is a type error, which `@ts-expect-error` pins. The
 * functions are never called; a line that compiled would make its directive fail the type check.
 */
export const mistakes = (engine: Engine.Engine<Minekube>) =>
  Effect.gen(function* () {
    // A relation the type does not have.
    // @ts-expect-error network has no relation "owner"
    yield* engine.check("network:play", "owner", "user:alice");
    // An object type the model does not have.
    // @ts-expect-error planet is no type of the model
    yield* engine.check("planet:earth", "member", "user:alice");
    // A subject type that cannot have the relation.
    // @ts-expect-error a network is never a member of a network
    yield* engine.check("network:play", "member", "network:lobby");
    // Not an id of the type at all.
    // @ts-expect-error a type and an id, joined by a colon
    yield* engine.check("play", "member", "user:alice");
    // A tuple on a relation that is made of others takes none.
    // @ts-expect-error can_join takes no tuples
    yield* engine.write({ adds: [{ object: "network:play", relation: "can_join", subject: "user:alice" }] });
    // A subject type the relation does not list.
    // @ts-expect-error banned takes users, not groups
    yield* engine.write({ adds: [{ object: "network:play", relation: "banned", subject: "group:staff#member" }] });
    // A userset of a relation the group does not have.
    // @ts-expect-error group has no relation owner
    yield* engine.write({ adds: [{ object: "network:play", relation: "admin", subject: "group:staff#owner" }] });
    // Listing objects of a relation for a subject that cannot have it.
    // @ts-expect-error a principal is never an admin
    yield* engine.listObjects("network", "admin", "principal:ci");
    // Listing subjects of a type that cannot have the relation.
    // @ts-expect-error organizations are never members of a group
    yield* engine.listSubjects("group:staff", "member", "organization");
    // The ones that are allowed.
    yield* engine.check("network:play", "deployer", "principal:ci");
    yield* engine.check("network:play", "member", "group:staff#member");
    yield* engine.write({ adds: [{ object: "network:play", relation: "deployer", subject: "oidc_rule:gh#match" }] });
    yield* engine.listObjects("network", "member", "user:alice");
    yield* engine.listSubjects("network:play", "deployer", "principal");
  });

/** A definition that names what it does not have does not compile either. */
export const badModels = () => {
  // @ts-expect-error computed("owner") is no relation of network
  Model.make({ user: {}, network: { member: Model.computed("owner") } });
  // @ts-expect-error direct names group, which is no type of the model
  Model.make({ user: {}, network: { member: Model.direct("user", "group#member") } });
  // @ts-expect-error through("parent", ...) names a relation the type does not have
  Model.make({ user: {}, network: { member: Model.through("parent", "member"), admin: Model.direct("user") } });
  // @ts-expect-error the tupleset relation must name types alone, not usersets
  Model.make({ user: {}, group: { member: Model.direct("user") }, network: { parent: Model.direct("group#member"), member: Model.through("parent", "member") } });
  // @ts-expect-error nothing a parent type has is called viewer
  Model.make({ user: {}, folder: { editor: Model.direct("user") }, doc: { parent: Model.direct("folder"), viewer: Model.through("parent", "viewer") } });
  // The ones that are allowed.
  Model.make({ user: {}, folder: { viewer: Model.direct("user") }, doc: { parent: Model.direct("folder"), viewer: Model.through("parent", "viewer") } });
};
