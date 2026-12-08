import { describe, expect, it } from "bun:test";
import type { Grant } from "@minekube/network/Access";
import { Array, Effect, Exit, Option } from "effect";
import { bunDatabase } from "../../../../packages/platform/permissions/test/BunDatabase.ts";
import * as Access from "../src/Access.ts";

const alexId = "11111111-1111-4111-8111-111111111111";
const samId = "22222222-2222-4222-8222-222222222222";
const alex = `account:${alexId}`;
const sam = `account:${samId}`;
const play = Access.networkScope("play");
const grant = (role: Grant["role"], subject: string): Grant => ({ role, subject });

/** A network's permissions over a database of its own, as its Durable Object opens them. */
const network = Effect.gen(function* () {
  const database = bunDatabase();
  const permissions = yield* Access.open({ database, id: "network:play", owns: ({ type }) => type === "network" || type === "oidc_rule" || type === "api", outbox: true });
  return { database, permissions };
});

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

/** Whether the effect gives `expected`. */
const is = <A, E>(effect: Effect.Effect<A, E>, expected: A) => Effect.flatMap(effect, (value) => Effect.sync(() => expect(value).toEqual(expected)));

describe("subjects", () => {
  it("map between what every surface writes and what the engine keeps", () => {
    expect(Access.engineSubject(play, alex)).toBe(alex);
    expect(Access.engineSubject(play, "oidc:ci")).toBe("oidc_rule:play/ci#match");
    expect(Access.engineSubject(Access.apiScope, "oidc:ci")).toBe("oidc_rule:@api/ci#match");
    expect(Access.engineSubject(play, "servers:lobby")).toBe("network:lobby#instance");
    // A host is a subject of its own, which only `uses` takes.
    expect(Access.engineSubject(play, "host:cloud-games")).toBe("host:cloud-games");
    expect(Access.engineSubject(play, "host:system:serviceaccount:ns:host")).toBe("host:system:serviceaccount:ns:host");
    for (const subject of [alex, "oidc:ci", "servers:lobby", "host:cloud-games", "host:system:serviceaccount:ns:host"]) {
      expect(Access.accessSubject(play, Access.engineSubject(play, subject))).toEqual(Option.some(subject));
    }
    // A rule of another scope is no subject of this one.
    expect(Access.accessSubject(play, "oidc_rule:other/ci#match")).toEqual(Option.none());
  });

  it("show a scope's tuples sorted, and leave out what is no role of it", () => {
    const tuples = [
      { object: "network:play", relation: "join", subject: "network:lobby#instance" },
      { object: "network:play", relation: "owner", subject: alex },
      { object: "network:play", relation: "instance", subject: "instance:abc" },
      { object: "network:play", relation: "admin", subject: "oidc_rule:play/ci#match" },
    ];
    expect(Access.grantsOf(play, tuples)).toEqual([
      grant("admin", "oidc:ci"),
      grant("join", "servers:lobby"),
      grant("owner", alex),
    ]);
  });
});

describe("plan", () => {
  const owner = [grant("owner", alex)];

  it("changes only what differs, once", () => {
    const planned = Access.plan(play, [...owner, grant("admin", sam)], {
      adds: [grant("admin", sam), grant("deployer", sam), grant("deployer", sam)],
      removes: [grant("allocator", sam), grant("admin", sam)].slice(0, 1),
    });
    expect(planned).toEqual({ _tag: "Plan", adds: [grant("deployer", sam)], removes: [] });
    const removing = Access.plan(play, [...owner, grant("admin", sam)], { adds: [], removes: [grant("admin", sam), grant("admin", sam)] });
    expect(removing).toEqual({ _tag: "Plan", adds: [], removes: [grant("admin", sam)] });
  });

  it("refuses a role the scope does not have and a subject the role does not take", () => {
    expect(Access.plan(play, owner, { adds: [grant("login_server", "servers:lobby")], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(Access.apiScope, [], { adds: [grant("deployer", alex)], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    // An owner is an account; a join is a rule or servers; an account does not join.
    expect(Access.plan(play, owner, { adds: [grant("owner", "oidc:ci")], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(play, owner, { adds: [grant("owner", "servers:lobby")], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(play, owner, { adds: [grant("join", sam)], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(Access.apiScope, [], { adds: [grant("admin", "servers:lobby")], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(Access.apiScope, [], { adds: [grant("login_server", sam)], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(Access.apiScope, [], { adds: [grant("login_server", "servers:play")], removes: [] })).toMatchObject({ _tag: "Plan" });
  });

  it("refuses a tuple both given and taken back", () => {
    expect(Access.plan(play, [...owner, grant("admin", sam)], { adds: [grant("admin", sam)], removes: [grant("admin", sam)] })).toMatchObject({ _tag: "BadRequest" });
  });

  it("keeps at least one owner", () => {
    expect(Access.plan(play, owner, { adds: [], removes: [grant("owner", alex)] })).toMatchObject({ _tag: "Conflict" });
    expect(Access.plan(play, owner, { adds: [grant("owner", sam)], removes: [grant("owner", alex)] })).toMatchObject({ _tag: "Plan" });
    // The API has no owners to keep.
    expect(Access.plan(Access.apiScope, [grant("admin", "oidc:deploy")], { adds: [], removes: [grant("admin", "oidc:deploy")] })).toMatchObject({ _tag: "Plan" });
    // An account is never an admin of the API: its session came from a login server's code.
    expect(Access.plan(Access.apiScope, [], { adds: [grant("admin", alex)], removes: [] })).toMatchObject({ _tag: "BadRequest" });
  });

  it("holds at most 1000 tuples, and still lets one go that is over", () => {
    const full = Array.makeBy(1000, (n) => grant("deployer", `oidc:r${n}`));
    expect(Access.plan(play, [...owner, ...full.slice(1)], { adds: [grant("admin", sam), ...full.slice(0, 1)], removes: [] })).toMatchObject({ _tag: "Conflict" });
    expect(Access.plan(play, [...owner, ...full.slice(2)], { adds: [grant("admin", sam)], removes: [] })).toMatchObject({ _tag: "Plan" });
    const over = [...owner, ...full];
    expect(Access.plan(play, over, { adds: [], removes: [full[0] ?? owner[0]!] })).toMatchObject({ _tag: "Plan" });
  });
});

describe("hosts: who owns one, and which one a network uses", () => {
  const cloud = Access.hostScope("cloud-games");
  const owner = [grant("owner", alex)];

  it("a network gives the role uses to a host only, a host has an owner who is an account only", () => {
    expect(Access.plan(play, owner, { adds: [grant("uses", "host:cloud-games")], removes: [] })).toEqual({ _tag: "Plan", adds: [grant("uses", "host:cloud-games")], removes: [] });
    for (const wrong of [alex, "oidc:ci", "servers:lobby"]) {
      expect(Access.plan(play, owner, { adds: [grant("uses", wrong)], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    }
    // Nothing else is given to a host, and the API has no uses.
    expect(Access.plan(play, owner, { adds: [grant("admin", "host:cloud-games")], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(Access.apiScope, [], { adds: [grant("uses", "host:cloud-games")], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(cloud, [], { adds: [grant("owner", alex)], removes: [] })).toMatchObject({ _tag: "Plan" });
    expect(Access.plan(cloud, [], { adds: [grant("owner", "oidc:ci")], removes: [] })).toMatchObject({ _tag: "BadRequest" });
    expect(Access.plan(cloud, [], { adds: [grant("admin", alex)], removes: [] })).toMatchObject({ _tag: "BadRequest" });
  });

  it("lists the hosts a network uses with its other roles, and a host's owner as its only role", () =>
    run(Effect.gen(function* () {
      const database = bunDatabase();
      const permissions = yield* Access.open({ database, id: "owners", owns: ({ type }) => type === "host" || type === "network", outbox: true });
      yield* Access.write(permissions, play, { adds: [grant("owner", alex), grant("uses", "host:cloud-games")], removes: [] });
      yield* Access.write(permissions, cloud, { adds: [grant("owner", sam)], removes: [] });
      const ofPlay = yield* Access.read(permissions, play);
      const ofCloud = yield* Access.read(permissions, cloud);
      expect(Access.grantsOf(play, ofPlay)).toEqual([grant("owner", alex), grant("uses", "host:cloud-games")]);
      expect(Access.grantsOf(cloud, ofCloud)).toEqual([grant("owner", sam)]);
      // Who owns the host is the engine's to say, and nobody else is its owner.
      const samOwns = yield* Access.can(permissions, { scope: cloud, roles: ["owner"], who: Access.account(samId) });
      const alexOwns = yield* Access.can(permissions, { scope: cloud, roles: ["owner"], who: Access.account(alexId) });
      expect([samOwns, alexOwns]).toEqual([true, false]);
      // The index of who owns what keeps an account's hosts as it keeps its networks, and the networks' uses of hosts, so a
      // host's sockets are found by its id in every network that uses it.
      const entries = yield* permissions.shard.outbox.pending(100);
      expect(Array.map(Access.indexed(entries), (entry) => `${entry.tuple.object.type}:${entry.tuple.object.id} ${entry.tuple.subject.id}`)).toEqual([`network:play ${alexId}`, "network:play cloud-games", `host:cloud-games ${samId}`]);
    })));
});

describe("what a role lets", () => {
  const ask = (permissions: Access.Permissions, roles: Parameters<typeof Access.can>[1]["roles"], who: Access.Who) => Access.can(permissions, { scope: play, roles, who });

  it("follows the model: an owner is an admin, an admin deploys and allocates", () =>
    run(Effect.gen(function* () {
      const { permissions } = yield* network;
      yield* Access.write(permissions, play, { adds: [grant("owner", alex), grant("deployer", sam)], removes: [] });
      // The subject is the whole `account:<id>` as the engine writes it.
      expect(Access.account(alexId).subject).toBe(alex);
      const owner: Access.Who = { subject: alex, contextual: [] };
      const deployer: Access.Who = { subject: sam, contextual: [] };
      yield* is(ask(permissions, ["owner"], owner), true);
      yield* is(ask(permissions, ["admin"], owner), true);
      yield* is(ask(permissions, ["deployer", "allocator"], owner), true);
      yield* is(ask(permissions, ["deployer"], deployer), true);
      yield* is(ask(permissions, ["admin"], deployer), false);
      yield* is(ask(permissions, ["allocator"], deployer), false);
      yield* is(ask(permissions, ["join"], owner), false);
    })));

  it("gives a token the roles of the rules it matches, for that one question", () =>
    run(Effect.gen(function* () {
      const { permissions } = yield* network;
      yield* Access.write(permissions, play, { adds: [grant("owner", alex), grant("deployer", "oidc:ci"), grant("join", "oidc:paper")], removes: [] });
      const token = (...ids: ReadonlyArray<string>): Access.Who => ({ subject: Access.principal, contextual: Access.matches(play, ids) });
      yield* is(ask(permissions, ["deployer"], token("ci")), true);
      yield* is(ask(permissions, ["admin"], token("ci")), false);
      yield* is(ask(permissions, ["deployer"], token("paper")), false);
      yield* is(ask(permissions, ["join"], token("paper")), true);
      // A token that matches nothing has nothing, and a rule that has no tuple gives nothing.
      yield* is(ask(permissions, ["deployer", "join"], token()), false);
      yield* is(ask(permissions, ["deployer"], token("other")), false);
      // Nothing is kept of what a token proved: the same subject without its facts has no role.
      yield* is(ask(permissions, ["deployer"], { subject: Access.principal, contextual: [] }), false);
    })));

  it("lets a member server allocate in its own network, and join where another network's servers are given join", () =>
    run(Effect.gen(function* () {
      const { permissions } = yield* network;
      yield* Access.write(permissions, play, { adds: [grant("owner", alex), grant("join", "servers:lobby")], removes: [] });
      const own = Access.memberOf("play", "abc");
      const lobby = Access.memberOf("lobby", "def");
      yield* is(ask(permissions, ["allocator"], own), true);
      yield* is(ask(permissions, ["deployer"], own), false);
      yield* is(ask(permissions, ["admin"], own), false);
      yield* is(ask(permissions, ["allocator"], lobby), false);
      yield* is(ask(permissions, ["join"], lobby), true);
      yield* is(ask(permissions, ["join"], Access.memberOf("arena", "ghi")), false);
      // The probe the check endpoint uses for `servers:<network>`.
      yield* is(ask(permissions, ["join"], Access.whoIs(play, "servers:lobby")), true);
      yield* is(ask(permissions, ["join"], Access.whoIs(play, "servers:arena")), false);
      yield* is(ask(permissions, ["deployer"], Access.whoIs(play, "oidc:ci")), false);
    })));

  it("holds the API's roles apart: an admin is a token of an OIDC rule a tuple names, a login server a member of a network a tuple names", () =>
    run(Effect.gen(function* () {
      const { permissions } = yield* network;
      const api = (roles: Parameters<typeof Access.can>[1]["roles"], who: Access.Who) => Access.can(permissions, { scope: Access.apiScope, roles, who });
      yield* Access.write(permissions, Access.apiScope, { adds: [grant("admin", "oidc:deploy"), grant("login_server", "servers:play")], removes: [] });
      yield* is(api(["admin"], { subject: Access.principal, contextual: Access.matches(Access.apiScope, ["deploy"]) }), true);
      yield* is(api(["admin"], { subject: Access.principal, contextual: Access.matches(Access.apiScope, ["other"]) }), false);
      yield* is(api(["admin"], { subject: alex, contextual: [] }), false);
      yield* is(api(["login_server"], Access.memberOf("play", "abc")), true);
      yield* is(api(["login_server"], Access.memberOf("lobby", "abc")), false);
      // A network's own admins are no API admins.
      yield* is(api(["admin"], Access.memberOf("play", "abc")), false);
    })));
});

describe("storage", () => {
  it("is one with the transaction around it: a rollback takes the tuples back, and the cache with them", () =>
    run(Effect.gen(function* () {
      const { database, permissions } = yield* network;
      yield* Access.write(permissions, play, { adds: [grant("owner", alex)], removes: [] });
      const asked = { scope: play, roles: ["admin"] as const, who: { subject: sam, contextual: [] } };
      yield* is(Access.can(permissions, asked), false);
      // The state of the object and its tuples go in one transaction; this one fails after the tuple was written.
      const attempt = yield* Effect.exit(Effect.sync(() =>
        database.transactionSync(() => {
          // oxlint-disable-next-line effecttsgo/run-effect-inside-effect -- the database's transaction callback is synchronous, as a Durable Object's.
          Effect.runSync(Access.write(permissions, play, { adds: [grant("admin", sam)], removes: [] }));
          throw new Error("the state's write failed");
        })));
      expect(Exit.isFailure(attempt)).toBe(true);
      yield* permissions.shard.invalidate;
      yield* is(Access.can(permissions, asked), false);
      const kept = yield* Access.read(permissions, play);
      expect(Access.grantsOf(play, kept)).toEqual([grant("owner", alex)]);
      // Committed, it is there: also for a check the cache answered before.
      // oxlint-disable-next-line effecttsgo/run-effect-inside-effect -- the same synchronous callback.
      database.transactionSync(() => Effect.runSync(Access.write(permissions, play, { adds: [grant("admin", sam)], removes: [] })));
      yield* permissions.shard.invalidate;
      yield* is(Access.can(permissions, asked), true);
    })));

  it("numbers every change for the index of who owns what, and the index lists a deliver of them once", () =>
    run(Effect.gen(function* () {
      const { permissions } = yield* network;
      yield* Access.write(permissions, play, { adds: [grant("owner", alex), grant("admin", "oidc:ci")], removes: [] });
      yield* Access.write(permissions, play, { adds: [grant("owner", sam)], removes: [grant("owner", alex)] });
      const entries = yield* permissions.shard.outbox.pending(100);
      // Everything is in the outbox, accounts or not: the index keeps the account tuples of a network.
      expect(entries.length).toBe(4);
      const indexed = Array.map(Access.indexed(entries), (entry) => `${entry.op} ${entry.tuple.subject.id}`);
      expect(indexed).toEqual([
        `add ${alexId}`,
        // A write takes back first, then gives.
        `delete ${alexId}`,
        `add ${samId}`,
      ]);
    })));
});

describe("what it costs in SQLite", () => {
  it("is one query for a cold check of a role, none for a warm one, and a write is its rows plus the outbox's", () =>
    run(Effect.gen(function* () {
      const { permissions } = yield* network;
      yield* Access.write(permissions, play, { adds: [grant("owner", alex), grant("deployer", "oidc:ci")], removes: [] });
      yield* permissions.shard.invalidate;
      yield* permissions.shard.resetStats;
      const deploy = { scope: play, roles: ["deployer"] as const, who: { subject: alex, contextual: [] } };
      yield* is(Access.can(permissions, deploy), true);
      const cold = yield* permissions.shard.stats;
      // One object (the network) read once, whichever roles imply the one asked: its tuples are one query, here its two rows.
      expect(cold).toMatchObject({ reads: 1, queries: 1, rowsRead: 2, rowsWritten: 0, cacheMisses: 1 });
      yield* permissions.shard.resetStats;
      yield* is(Access.can(permissions, deploy), true);
      const warm = yield* permissions.shard.stats;
      expect(warm).toMatchObject({ queries: 0, rowsRead: 0, rowsWritten: 0 });
      // A write of one tuple: the tuple and its outbox entry, two rows; the delivery later deletes the entry.
      yield* permissions.shard.resetStats;
      yield* Access.write(permissions, play, { adds: [grant("admin", sam)], removes: [] });
      const written = yield* permissions.shard.stats;
      expect(written).toMatchObject({ writes: 1, rowsRead: 0, rowsWritten: 2 });
    })));
});

describe("a big change", () => {
  it("goes in batches the engine takes, in one transaction, and rolls back whole", () =>
    run(Effect.gen(function* () {
      const { database, permissions } = yield* network;
      const grants = Array.makeBy(250, (n) => grant("join", `servers:friend-${n}`));
      yield* Access.write(permissions, play, { adds: grants, removes: [] });
      const stored = yield* Access.read(permissions, play);
      expect(stored.length).toBe(250);
      const back = Array.take(grants, 150);
      yield* Access.write(permissions, play, { adds: [grant("owner", alex)], removes: back });
      const left = yield* Access.read(permissions, play);
      expect(left.length).toBe(101);
      // A failure after some of the batches took the others back with it.
      const attempt = yield* Effect.exit(Effect.sync(() =>
        database.transactionSync(() => {
          // oxlint-disable-next-line effecttsgo/run-effect-inside-effect -- the database's transaction callback is synchronous, as a Durable Object's.
          Effect.runSync(Access.write(permissions, play, { adds: [], removes: Array.drop(grants, 150) }));
          throw new Error("the state's write failed");
        })));
      expect(Exit.isFailure(attempt)).toBe(true);
      yield* permissions.shard.invalidate;
      const kept = yield* Access.read(permissions, play);
      expect(kept.length).toBe(101);
    })));
});
