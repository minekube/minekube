/**
 * Who may do what, as the API decides it: one model, `@minekube/permissions`' engine over it, and the words every surface
 * uses for it (`@minekube/network/Access`). Developers never write the model, they say who has which role.
 *
 * Objects: `api` (one, the API itself, `api:self`), `account`, `network`, `host`, `instance` (a member key) and
 * `oidc_rule`. A network has `owner`, `admin` (an owner is one), `deployer` (an admin is one: publish versions, deploy,
 * routes), `join` (who may bring a server in: an OIDC rule, or another network's servers), `allocator` (an admin is
 * one: ensure, set and delete managed instances), `uses` (the hosts it chooses to run its instances: its half of a
 * host's grant, which is data and never a tuple) and `instance` (its member servers, which no tuple holds). A host has
 * an `owner`, an account: who writes its grants, enrolls and revokes its key. The API has `admin`,
 * `login_server` (which servers may hand out login codes) and `operator` (the deployment's own admins, which no tuple
 * holds either).
 *
 * Stored tuples are decisions only: who was given a role. What a token proves holds for the one request, as contextual
 * tuples: the member server that signed it (`network:<n>#instance@instance:<id>`), the OIDC rules it matches
 * (`oidc_rule:<n>/<id>#match@principal:token`) and the operator it is (`api:self#operator@principal:token`). A network's
 * tuples live in its own Durable Object, written in the same transaction as the state they belong to; the API's in the
 * `Accounts` object, which also holds the reverse index of who owns which network or host, fed from their outboxes;
 * a host's in its own `Hosts` object.
 */
import { Engine, Model, ReverseIndex, Sqlite, type Tuple, TupleStore } from "@minekube/permissions";
import { type Grant, maxGrants, type Role } from "@minekube/network/Access";
import { Array, Effect, Option, Order, Predicate, String } from "effect";
import { dual } from "effect/Function";

const { computed, direct, union } = Model;

/** The model: ours and fixed. */
export const model = Model.make({
  account: {},
  instance: {},
  principal: {},
  oidc_rule: { match: direct("principal") },
  host: { owner: direct("account") },
  network: {
    owner: direct("account"),
    admin: union(computed("owner"), direct("account", "oidc_rule#match")),
    deployer: union(computed("admin"), direct("account", "oidc_rule#match")),
    allocator: union(computed("admin"), computed("instance"), direct("account", "oidc_rule#match")),
    join: direct("oidc_rule#match", "network#instance"),
    uses: direct("host"),
    instance: direct("instance"),
  },
  api: {
    operator: direct("principal"),
    admin: union(computed("operator"), direct("account", "oidc_rule#match")),
    login_server: direct("network#instance"),
  },
});

/** What a role is held on: a network, a host, or the API itself. */
export type Scope = { readonly _tag: "Network"; readonly network: string } | { readonly _tag: "Host"; readonly host: string } | { readonly _tag: "Api" };

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a scope from a name: no subject to pipe.
export const networkScope = (network: string): Scope => ({ _tag: "Network", network });

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a scope from a name: no subject to pipe.
export const hostScope = (host: string): Scope => ({ _tag: "Host", host });
export const apiScope: Scope = { _tag: "Api" };

/** The one object of the API itself. */
export const apiObject = "api:self";

/** The object a scope's roles are tuples of. */
export const objectOf = (scope: Scope) => (scope._tag === "Network" ? `network:${scope.network}` : scope._tag === "Host" ? `host:${scope.host}` : apiObject);

/** What names a scope's OIDC rules in an object id: the network, or `@api` (no network is named so); a host has none. */
const ruleScope = (scope: Scope) => (scope._tag === "Network" ? scope.network : scope._tag === "Host" ? "@host" : "@api");

/** The object of an OIDC rule of a scope: `oidc_rule:play/ci`. */
export const ruleObject: {
  (id: string): (scope: Scope) => string;
  (scope: Scope, id: string): string;
} = dual(2, (scope: Scope, id: string) => `oidc_rule:${ruleScope(scope)}/${id}`);

/** The roles a scope has, as the API takes them. */
export const rolesOf = (scope: Scope): ReadonlyArray<Role> =>
  scope._tag === "Network" ? ["owner", "admin", "deployer", "allocator", "join", "uses"] : scope._tag === "Host" ? ["owner"] : ["admin", "login_server"];

/** The kinds of subject a role takes, as every surface writes them (`account:`, `oidc:`, `servers:`, `host:`). */
const takes = (scope: Scope, role: Role): ReadonlyArray<"account" | "oidc" | "servers" | "host"> => {
  if (scope._tag === "Host") return ["account"];
  if (scope._tag === "Api") return role === "admin" ? ["account", "oidc"] : ["servers", "oidc"];
  switch (role) {
    case "owner":
      return ["account"];
    case "join":
      return ["oidc", "servers"];
    case "uses":
      return ["host"];
    default:
      return ["account", "oidc"];
  }
};

/** The kind of subject written as `account:<id>`, `oidc:<rule>` or `servers:<network>`, and what follows the colon. */
const kindOf = (subject: string) => {
  const colon = String.indexOf(":")(subject);
  return Option.match(colon, {
    onNone: () => ({ kind: subject, rest: "" }),
    onSome: (at) => ({ kind: String.slice(0, at)(subject), rest: String.slice(at + 1)(subject) }),
  });
};

/** A subject as the engine writes it: `oidc:ci` of the network `play` is `oidc_rule:play/ci#match`. */
export const engineSubject: {
  (subject: string): (scope: Scope) => string;
  (scope: Scope, subject: string): string;
} = dual(2, (scope: Scope, subject: string): string => {
  const { kind, rest } = kindOf(subject);
  switch (kind) {
    case "oidc":
      return `${ruleObject(scope, rest)}#match`;
    case "servers":
      return `network:${rest}#instance`;
    default:
      return subject;
  }
});

/** A subject as every surface writes it, back from the engine's; none for one that is not of this scope (another network's OIDC rule). */
export const accessSubject: {
  (subject: string): (scope: Scope) => Option.Option<string>;
  (scope: Scope, subject: string): Option.Option<string>;
} = dual(2, (scope: Scope, subject: string): Option.Option<string> => {
  if (String.startsWith("account:")(subject) || String.startsWith("host:")(subject)) return Option.some(subject);
  if (String.startsWith("network:")(subject) && String.endsWith("#instance")(subject)) {
    return Option.some(`servers:${String.slice("network:".length, -"#instance".length)(subject)}`);
  }
  const prefix = `oidc_rule:${ruleScope(scope)}/`;
  if (String.startsWith(prefix)(subject) && String.endsWith("#match")(subject)) return Option.some(`oidc:${String.slice(prefix.length, -"#match".length)(subject)}`);
  return Option.none();
});

/** A role given to a subject, as a tuple of the scope's object. */
export const tupleOf: {
  (grant: Grant): (scope: Scope) => Tuple.TupleText;
  (scope: Scope, grant: Grant): Tuple.TupleText;
} = dual(2, (scope: Scope, grant: Grant): Tuple.TupleText => ({ object: objectOf(scope), relation: grant.role, subject: engineSubject(scope, grant.subject) }));

/** A tuple of the scope's object as the API shows it; none for one that is no role of it. */
export const grantOf: {
  (tuple: Tuple.TupleText): (scope: Scope) => Option.Option<Grant>;
  (scope: Scope, tuple: Tuple.TupleText): Option.Option<Grant>;
} = dual(2, (scope: Scope, tuple: Tuple.TupleText): Option.Option<Grant> => {
  const role = Array.findFirst(rolesOf(scope), (known) => known === tuple.relation);
  return Option.flatMap(role, (found) => Option.map(accessSubject(scope, tuple.subject), (subject) => ({ role: found, subject })));
});

const order = Order.combine(Order.mapInput(Order.String, (grant: Grant) => grant.role), Order.mapInput(Order.String, (grant: Grant) => grant.subject));

/** The tuples of a scope's object as the API shows them, sorted by role and subject. */
export const grantsOf: {
  (tuples: ReadonlyArray<Tuple.TupleText>): (scope: Scope) => ReadonlyArray<Grant>;
  (scope: Scope, tuples: ReadonlyArray<Tuple.TupleText>): ReadonlyArray<Grant>;
} = dual(2, (scope: Scope, tuples: ReadonlyArray<Tuple.TupleText>): ReadonlyArray<Grant> =>
  Array.sort(Array.getSomes(Array.map(tuples, (tuple) => grantOf(scope, tuple))), order));

const keyOf = (grant: Grant) => `${grant.role} ${grant.subject}`;

/** What to give and take back, each as `Grant`s. */
export interface Change {
  readonly adds: ReadonlyArray<Grant>;
  readonly removes: ReadonlyArray<Grant>;
}

/** What a change would do to what the object holds, or why it is refused. */
export type Planned =
  | {
    readonly _tag: "Plan";
    /** The tuples that are new, and the ones that are there to take back. */
    readonly adds: ReadonlyArray<Grant>;
    readonly removes: ReadonlyArray<Grant>;
  }
  | { readonly _tag: "BadRequest" | "Conflict"; readonly reason: string };

/**
 * A change against what the object holds: the tuples it changes (none for one that is there, or gone), refused for a role
 * the scope does not have, a subject the role does not take, a tuple both given and taken back, a network left without
 * an owner it had, and a scope past `maxGrants`.
 */
export const plan: {
  (existing: ReadonlyArray<Grant>, change: Change): (scope: Scope) => Planned;
  (scope: Scope, existing: ReadonlyArray<Grant>, change: Change): Planned;
} = dual(3, (scope: Scope, existing: ReadonlyArray<Grant>, change: Change): Planned => {
  for (const grant of [...change.adds, ...change.removes]) {
    const roles = rolesOf(scope);
    if (!Array.contains(roles, grant.role)) {
      return { _tag: "BadRequest", reason: `${grant.role} is no role of ${scope._tag === "Network" ? "a network" : scope._tag === "Host" ? "a host" : "the API"}: ${Array.join(roles, ", ")}` };
    }
    const kind = kindOf(grant.subject).kind;
    const allowed = takes(scope, grant.role);
    if (!Array.some(allowed, (one) => one === kind)) {
      return { _tag: "BadRequest", reason: `${grant.role} takes ${Array.join(Array.map(allowed, (one) => `${one}:`), " or ")} subjects, not ${grant.subject}` };
    }
  }
  const held = new Set(Array.map(existing, keyOf));
  const adds = Array.dedupeWith(Array.filter(change.adds, (grant) => !held.has(keyOf(grant))), (left: Grant, right: Grant) => keyOf(left) === keyOf(right));
  const taken = new Set(Array.map(change.removes, keyOf));
  const clash = Array.findFirst(change.adds, (grant) => taken.has(keyOf(grant)));
  if (Option.isSome(clash)) return { _tag: "BadRequest", reason: `${clash.value.role} for ${clash.value.subject} is both given and taken back` };
  const removes = Array.dedupeWith(Array.filter(change.removes, (grant) => held.has(keyOf(grant))), (left: Grant, right: Grant) => keyOf(left) === keyOf(right));
  const gone = new Set(Array.map(removes, keyOf));
  const owners = (grants: ReadonlyArray<Grant>) => Array.filter(grants, (grant) => grant.role === "owner").length;
  const after = [...Array.filter(existing, (grant) => !gone.has(keyOf(grant))), ...adds];
  if (scope._tag === "Network" && owners(existing) > 0 && owners(after) === 0) {
    return { _tag: "Conflict", reason: "A network keeps at least one owner: give the role to another account before taking it back" };
  }
  if (after.length > maxGrants && after.length > existing.length) {
    return { _tag: "Conflict", reason: `${scope._tag === "Network" ? "A network" : "The API"} holds ${maxGrants} roles at most: take some back first` };
  }
  return { _tag: "Plan", adds, removes };
});

// What a token proves, for the one call.

/** Who a token is, as a subject of a check: it holds what the rules it matches give (`matches`) and what its operator is. */
export const principal = "principal:token";

/** The facts a token proves, as contextual tuples: the OIDC rules of `scope` it matches. */
export const matches: {
  (ids: ReadonlyArray<string>): (scope: Scope) => ReadonlyArray<Tuple.TupleText>;
  (scope: Scope, ids: ReadonlyArray<string>): ReadonlyArray<Tuple.TupleText>;
} = dual(2, (scope: Scope, ids: ReadonlyArray<string>): ReadonlyArray<Tuple.TupleText> =>
  Array.map(ids, (id) => ({ object: ruleObject(scope, id), relation: "match", subject: principal })));

/** The fact that a token belongs to an operator of the deployment who may do anything until the API's admins are tuples. */
export const operator: ReadonlyArray<Tuple.TupleText> = [{ object: apiObject, relation: "operator", subject: principal }];

/** The facts a member server proves by its signature: it is an instance of its network. */
export const memberOf: {
  (id: string): (network: string) => Who;
  (network: string, id: string): Who;
} = dual(2, (network: string, id: string): Who => ({
  subject: `instance:${id}`,
  contextual: [{ object: `network:${network}`, relation: "instance", subject: `instance:${id}` }],
}));

/** Who asks, as a check names them: the subject, and what its token proves for the one call. */
export interface Who {
  readonly subject: string;
  readonly contextual: ReadonlyArray<Tuple.TupleText>;
}

/**
 * `subject` (`account:<id>`, `oidc:<id>`, `servers:<network>`) as one who asks, for `GET .../access/check`: the account
 * itself, a token that matches the rule (as `principal:token` with that rule's match), a member server of the network (as a
 * probe instance, `instance:check`, that the network's keys name).
 */
export const whoIs: {
  (subject: string): (scope: Scope) => Who;
  (scope: Scope, subject: string): Who;
} = dual(2, (scope: Scope, subject: string): Who => {
  const { kind, rest } = kindOf(subject);
  switch (kind) {
    case "oidc":
      return { subject: principal, contextual: matches(scope, [rest]) };
    case "servers":
      return memberOf(rest, "check");
    default:
      return { subject, contextual: [] };
  }
});

/** The tuples that make an account the subject of a check. */
export const account = (id: string): Who => ({ subject: `account:${id}`, contextual: [] });

// Over storage.

/** What a Durable Object keeps of the engine: the engine over its own tuples, and the shard for its outbox and cache. */
export interface Permissions {
  readonly engine: Engine.UntypedEngine;
  readonly shard: Sqlite.SqliteShard;
}

/** The reverse index of an object that never lists: it reads nothing and keeps nothing. */
export const noIndex = ReverseIndex.ReverseIndex.of({
  lookup: () => Effect.succeed([]),
  deliver: (_, entries) => Effect.succeed({ applied: 0, skipped: entries.length }),
});

/**
 * The engine over the tuples of this Durable Object (`Sqlite.shard`, whose writes join the transaction the caller opened:
 * `transactions: "joined"`, so a role is written in the same SQLite transaction as the state it belongs to; the caller
 * calls `shard.invalidate` when it rolls back), where `owns` says which objects are its own. Every other object has no
 * tuples here: what is said of it comes contextual. With `outbox`, each change of a tuple is numbered for the index
 * that lists by subject, which the account object keeps (`Outbox`).
 */
export const open = (options: {
  readonly database: Sqlite.Database;
  readonly id: string;
  readonly owns: (object: { readonly type: string; readonly id: string }) => boolean;
  readonly outbox: boolean;
  readonly index?: ReverseIndex.ReverseIndex["Service"];
}): Effect.Effect<Permissions, Engine.EngineError> =>
  Effect.gen(function* () {
    const local = yield* Sqlite.shard({ database: options.database, id: options.id, transactions: "joined", outbox: options.outbox });
    const none: TupleStore.Shard = { id: `${options.id}/none`, read: () => Effect.succeed({ tuples: [] }), write: () => Effect.die("A Durable Object keeps only the tuples of its own objects") };
    const store = TupleStore.TupleStore.of({ shard: (object) => Effect.succeed(options.owns(object) ? local.shard : none) });
    const engine = yield* Engine.make(model).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a constructor: the engine is made once per object, over its own store.
      Effect.provideService(TupleStore.TupleStore, store),
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the same constructor.
      Effect.provideService(ReverseIndex.ReverseIndex, options.index ?? noIndex),
    );
    return { engine: engine.untyped, shard: local };
  });

/** The tuples an object holds, all of them (at most `maxGrants`). */
export const read: {
  (scope: Scope): (permissions: Permissions) => Effect.Effect<ReadonlyArray<Tuple.TupleText>, Engine.EngineError>;
  (permissions: Permissions, scope: Scope): Effect.Effect<ReadonlyArray<Tuple.TupleText>, Engine.EngineError>;
} = dual(2, (permissions: Permissions, scope: Scope) =>
  Effect.map(permissions.engine.read({ object: objectOf(scope), limit: maxGrants }), (page) => page.tuples));

/** Whether `subject` has any of `roles` on the scope's object, with the facts its token proves. */
export const can: {
  (asked: Asked): (permissions: Permissions) => Effect.Effect<boolean, Engine.EngineError>;
  (permissions: Permissions, asked: Asked): Effect.Effect<boolean, Engine.EngineError>;
} = dual(2, (permissions: Permissions, asked: Asked) =>
  Effect.map(
    permissions.engine.checkMany(Array.map(asked.roles, (role) => ({ object: objectOf(asked.scope), relation: role, subject: asked.who.subject })), { contextual: asked.who.contextual }),
    Array.some(Predicate.isTruthy),
  ));

/** A question: whether `who` has any of `roles` on the scope's object. */
export interface Asked {
  readonly scope: Scope;
  readonly roles: ReadonlyArray<Role>;
  readonly who: Who;
}

/**
 * What the account index keeps of an outbox entry: an account's tuple on a network or a host, and a network's use of a
 * host (`uses`), so the networks a host serves are found by its id, also those whose grant no host index has yet.
 */
export const indexed = (entries: ReadonlyArray<Tuple.OutboxEntry>) =>
  Array.filter(entries, ({ tuple }) =>
    ((tuple.object.type === "network" || tuple.object.type === "host") && tuple.subject.type === "account") ||
    (tuple.object.type === "network" && tuple.relation === "uses" && tuple.subject.type === "host"));

/** The most tuples one write of the engine takes (`LimitExceeded` past it): a change of more goes in batches of the same transaction. */
const writeBatch = 100;

/**
 * Gives and takes back roles of a scope (idempotent: a tuple that is there or gone is skipped), in as many writes of the
 * engine as its batch asks for. They all run inside the transaction the caller opened (`transactions: "joined"`), so
 * the change is one: takes back first, then gives.
 */
export const write: {
  (scope: Scope, change: Change): (permissions: Permissions) => Effect.Effect<void, Engine.EngineError>;
  (permissions: Permissions, scope: Scope, change: Change): Effect.Effect<void, Engine.EngineError>;
} = dual(3, (permissions: Permissions, scope: Scope, change: Change) =>
  Effect.forEach(
    [
      ...Array.map(Array.chunksOf(Array.map(change.removes, (grant) => tupleOf(scope, grant)), writeBatch), (deletes) => ({ adds: [], deletes })),
      ...Array.map(Array.chunksOf(Array.map(change.adds, (grant) => tupleOf(scope, grant)), writeBatch), (adds) => ({ adds, deletes: [] })),
    ],
    (batch) => permissions.engine.write(batch),
    { concurrency: 1, discard: true },
  ));
