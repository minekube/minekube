import { describe, expect, it } from "bun:test";
import type { Grant } from "@minekube/network/Access";
import { Array, Effect, Option, Record, String } from "effect";
import * as Migrate from "../src/Migrate.ts";

/** An object's storage in memory, listed in key order as a Durable Object's is. */
const memory = (entries: Record.ReadonlyRecord<string, unknown>) => {
  const values = new Map<string, unknown>(Record.toEntries(entries));
  const store: Migrate.Store<never> = {
    get: (key) => Effect.sync(() => values.get(key)),
    put: (key, value) => Effect.sync(() => void values.set(key, value)),
    list: ({ prefix, limit, startAfter }) =>
      Effect.sync(() => {
        const keys = Array.sort(Array.filter([...values.keys()], (key) => String.startsWith(key, prefix) && (startAfter === undefined || key > startAfter)), String.Order);
        return new Map(Array.map(Array.take(keys, limit), (key) => [key, values.get(key)] as const));
      }),
    delete: (keys) => Effect.sync(() => Array.forEach(keys, (key) => values.delete(key))),
  };
  return { store, keys: () => Array.sort([...values.keys()], String.Order), values };
};

/** What the roles of a network collect while it migrates. */
const roles = () => {
  const given: Array<Grant> = [];
  return { given, roles: { give: (grants: ReadonlyArray<Grant>) => Effect.sync(() => void given.push(...grants)) } satisfies Migrate.Roles<never> };
};


describe("the one-off migration to admissions by epoch", () => {
  it("forgets the directory's old pointers and every invite used before it, once", () =>
    Effect.runPromise(Effect.gen(function* () {
      const used = Array.map(Array.range(1, 300), (n) => [`invite:used${n}`, { network: "alpha", expiresAt: 1, usedBy: "abc" }] as const);
      const directory = memory({
        ...Record.fromEntries(used),
        "invite:unused": { network: "alpha", expiresAt: 1 },
        "networkInvite:alpha:unused": 1,
        "key:abc": "alpha",
        "invited:abc": "alpha",
        "key:def": "beta",
        "relay:r1": { id: "r1" },
      });
      yield* Migrate.directory(directory.store);
      expect(directory.keys()).toEqual(["invite:unused", "networkInvite:alpha:unused", "relay:r1", "storage"]);
      // Once: an invite used after it stays, as it may be shown again until its network admitted the key.
      directory.values.set("invite:new", { network: "alpha", expiresAt: 1, usedBy: "abc" });
      yield* Migrate.directory(directory.store);
      expect(directory.values.has("invite:new")).toBe(true);
    })));

  it("keeps a network as deployed main left it taken, also when it stops between marking and sweeping", () =>
    Effect.runPromise(Effect.gen(function* () {
      // An admin claimed it before networks had owners: what main stored of it.
      const main = memory({ "instance:abc": { id: "abc" }, "granted:abc": { labels: {} }, name: "alpha" });
      // The object stops after its first write, as when it is evicted midway.
      let writes = 0;
      const stopping: Migrate.Store<never> = {
        ...main.store,
        delete: (keys) => (writes++ === 0 ? Effect.die("evicted") : main.store.delete(keys)),
      };
      const stopped = yield* Effect.exit(Migrate.network({ store: stopping, roles: roles().roles }));
      expect(stopped._tag).toBe("Failure");
      expect(main.values.get("used")).toBe(true);
      yield* Migrate.network({ store: main.store, roles: roles().roles });
      expect(main.keys()).toEqual(["name", "storage", "used"]);
      // A network a new key left only (`left:`) is taken too.
      const left = memory({ "left:abc": 3 });
      yield* Migrate.network({ store: left.store, roles: roles().roles });
      expect(left.values.get("used")).toBe(true);
    })));

  it("forgets a network's old members, and keeps a network that had any from being taken", () =>
    Effect.runPromise(Effect.gen(function* () {
      const network = memory({ "member:abc": { labels: {} }, "instance:abc": { id: "abc" }, name: "alpha" });
      yield* Migrate.network({ store: network.store, roles: roles().roles });
      expect(network.keys()).toEqual(["name", "storage", "used"]);
      const empty = memory({});
      yield* Migrate.network({ store: empty.store, roles: roles().roles });
      expect(empty.keys()).toEqual(["storage"]);
    })));
});

const github = { issuer: "https://token.actions.githubusercontent.com", audience: "minekube", subject: "repo:acme/play:", match: "prefix" as const };

describe("moveTrust", () => {
  it("makes an OIDC rule of a plain trust rule, with the same id for the same rule", () => {
    const moved = Migrate.moveTrust({ key: "k", rule: { ...github, labels: { game: "a" } } });
    expect(Option.isSome(moved)).toBe(true);
    const value = Option.getOrThrow(moved);
    expect(value.join).toBe(`oidc:${value.rule?.id}`);
    expect(value.rule?.rule).toEqual({ issuer: github.issuer, audience: "minekube", labels: { game: "a" }, subjectPrefix: "repo:acme/play:" });
    expect(Option.getOrThrow(Migrate.moveTrust({ key: "other", rule: github })).rule?.id).toBe(value.rule?.id);
    const exact = Option.getOrThrow(Migrate.moveTrust({ key: "k", rule: { ...github, match: "exact", subject: "repo:acme/play:ref:main" } }));
    expect(exact.rule?.rule).toMatchObject({ subject: "repo:acme/play:ref:main" });
    expect(exact.rule?.id).not.toBe(value.rule?.id);
    expect(value.rule?.id).toMatch(/^r[0-9a-f]{8}$/u);
  });

  it("makes a join for the servers of a network of a network's rule for all its servers, and no OIDC rule", () => {
    const moved = Migrate.moveTrust({ key: "k", rule: { kind: "network", issuer: "https://api.example/n/lobby", audience: "minekube", subject: "", match: "prefix" } });
    expect(Option.getOrThrow(moved)).toEqual({ key: "k", join: "servers:lobby" });
    expect(Option.isNone(Migrate.moveTrust({ key: "k", rule: { kind: "network", issuer: "https://api.example/x", audience: "minekube", subject: "", match: "prefix" } }))).toBe(true);
  });

  it("drops a network's rule for some of its servers: no role is that narrow, and a move never widens", () => {
    const network = { kind: "network" as const, issuer: "https://api.example/n/lobby", audience: "minekube" };
    expect(Option.isNone(Migrate.moveTrust({ key: "k", rule: { ...network, subject: "abc", match: "exact" } }))).toBe(true);
    expect(Option.isNone(Migrate.moveTrust({ key: "k", rule: { ...network, subject: "ab", match: "prefix" } }))).toBe(true);
  });
});

describe("a network's roles as tuples", () => {
  const stored = () =>
    memory({
      name: "alpha",
      storage: 2,
      owner: { id: "11111111-1111-4111-8111-111111111111", name: "Alex" },
      "trust:a": github,
      "trust:b": { kind: "network", issuer: "https://api.example/n/lobby", audience: "minekube", subject: "", match: "prefix" },
      "trust:c": { kind: "network", issuer: "https://api.example/n/arena", audience: "minekube", subject: "one", match: "exact" },
      "membership:m1": { id: "m1", rule: "a" },
      "membership:m2": { id: "m2", rule: "b" },
      "membership:m3": { id: "m3", rule: "gone" },
      "membership:m4": { id: "m4" },
      "membership:m5": { id: "m5", rule: "c" },
    });

  it("makes the owner an owner and the founder, the rules OIDC rules with joins, and the members name the join that let them in", () =>
    Effect.runPromise(Effect.gen(function* () {
      const network = stored();
      const { given, roles: collector } = roles();
      yield* Migrate.network({ store: network.store, roles: collector });
      const id = Option.getOrThrow(Migrate.moveTrust({ key: "a", rule: github })).rule?.id ?? "";
      expect(given).toEqual([
        { role: "owner", subject: "account:11111111-1111-4111-8111-111111111111" },
        { role: "join", subject: `oidc:${id}` },
        { role: "join", subject: "servers:lobby" },
      ]);
      expect(network.keys()).toEqual(["founder", "membership:m1", "membership:m2", "membership:m3", "membership:m4", "membership:m5", "name", `oidc:${id}`, "storage"]);
      expect(network.values.get("founder")).toEqual({ id: "11111111-1111-4111-8111-111111111111", name: "Alex" });
      expect(network.values.get("membership:m1")).toEqual({ id: "m1", rule: `oidc:${id}` });
      expect(network.values.get("membership:m2")).toEqual({ id: "m2", rule: "servers:lobby" });
      // A member of a rule that is gone names none.
      expect(network.values.get("membership:m3")).toEqual({ id: "m3" });
      expect(network.values.get("membership:m4")).toEqual({ id: "m4" });
      // A member of a rule that named one server names none: the rule went, it joins again only by a new grant.
      expect(network.values.get("membership:m5")).toEqual({ id: "m5" });
      expect(network.values.get("storage")).toBe(4);
    })));

  it("leaves the roles of version 3 as they are: its members keep the role that let them in", () =>
    Effect.runPromise(Effect.gen(function* () {
      const network = memory({
        name: "alpha",
        storage: 3,
        "oidc:ci": { issuer: "https://x", audience: "minekube", subject: "a" },
        "membership:m1": { epoch: 1, labels: {}, rule: "oidc:ci" },
        "membership:m2": { epoch: 1, labels: {}, rule: "servers:lobby" },
      });
      const { given, roles: collector } = roles();
      yield* Migrate.network({ store: network.store, roles: collector });
      expect(network.values.get("membership:m1")).toEqual({ epoch: 1, labels: {}, rule: "oidc:ci" });
      expect(network.values.get("membership:m2")).toEqual({ epoch: 1, labels: {}, rule: "servers:lobby" });
      expect(Array.filter(given, (grant) => grant.role === "join" || grant.role === "owner")).toEqual([]);
      expect(network.values.get("storage")).toBe(4);
    })));

  it("gives the same after a stop, and nothing once marked", () =>
    Effect.runPromise(Effect.gen(function* () {
      const network = stored();
      const first = roles();
      // Stops at the first sweep, after the roles were given and before the trust records went.
      const stopping: Migrate.Store<never> = { ...network.store, delete: (keys) => (keys.includes("trust:a") ? Effect.die("evicted") : network.store.delete(keys)) };
      const stopped = yield* Effect.exit(Migrate.network({ store: stopping, roles: first.roles }));
      expect(stopped._tag).toBe("Failure");
      const second = roles();
      yield* Migrate.network({ store: network.store, roles: second.roles });
      expect(Array.filter(second.given, (grant) => grant.role === "join")).toEqual(Array.filter(first.given, (grant) => grant.role === "join"));
      const third = roles();
      yield* Migrate.network({ store: network.store, roles: third.roles });
      expect(third.given).toEqual([]);
    })));
});

describe("the accounts' owns: index", () => {
  it("moves every owns: record to the index in one delivery, and indexes the names", () =>
    Effect.runPromise(Effect.gen(function* () {
      const accounts = memory({ "owns:acc1:alpha": 1, "owns:acc1:beta": 1, "owns:acc2:gamma": 1, "account:acc1": { name: "Alex" }, "account:acc2": { id: "acc2" } });
      const moves: Array<ReadonlyArray<Migrate.Owning>> = [];
      const index = { move: (owning: ReadonlyArray<Migrate.Owning>) => Effect.sync(() => void moves.push(owning)) };
      yield* Migrate.accounts({ store: accounts.store, index });
      expect(moves).toEqual([[{ account: "acc1", network: "alpha" }, { account: "acc1", network: "beta" }, { account: "acc2", network: "gamma" }]]);
      expect(accounts.keys()).toEqual(["account:acc1", "account:acc2", "name:alex", "storage"]);
      expect(accounts.values.get("name:alex")).toBe("acc1");
      yield* Migrate.accounts({ store: accounts.store, index });
      expect(moves).toHaveLength(1);
    })));
});

describe("a network's hosts and priorities (storage version 4)", () => {
  it("has the network use each host it granted, and gives each instance priority 0 and the creation time its start says, once", () =>
    Effect.runPromise(Effect.gen(function* () {
      const network = memory({
        name: "alpha",
        storage: 3,
        "host:cloud-games": { grant: { maxRunning: 1, maxMemoryMiB: 1024, maxVolumeMiB: 0 } },
        "host:system:serviceaccount:ns:host": { grant: { maxRunning: 1, maxMemoryMiB: 1024, maxVolumeMiB: 0 } },
        "managed:lobby": { name: "lobby", generation: 2, since: 4_000, desired: "Running" },
        "managed:gone": { name: "gone", gone: true, generation: 1, resourceVersion: 5 },
      });
      const { given, roles: collector } = roles();
      yield* Migrate.network({ store: network.store, roles: collector });
      expect(given).toEqual([
        { role: "uses", subject: "host:cloud-games" },
        { role: "uses", subject: "host:system:serviceaccount:ns:host" },
      ]);
      expect(network.values.get("managed:lobby")).toEqual({ name: "lobby", generation: 2, since: 4_000, desired: "Running", priority: 0, createdAt: 4_000 });
      // A tombstone has none of it, and a rerun changes nothing.
      expect(network.values.get("managed:gone")).toEqual({ name: "gone", gone: true, generation: 1, resourceVersion: 5 });
      expect(network.values.get("storage")).toBe(4);
      network.values.set("managed:lobby", { name: "lobby", generation: 2, since: 4_000, desired: "Running", priority: 7, createdAt: 1 });
      yield* Migrate.network({ store: network.store, roles: collector });
      expect(network.values.get("managed:lobby")).toEqual({ name: "lobby", generation: 2, since: 4_000, desired: "Running", priority: 7, createdAt: 1 });
      expect(given).toHaveLength(2);
    })));
});
