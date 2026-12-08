/**
 * The one-off moves of a Durable Object's storage: to admissions by epoch (`Membership.ts`, storage version 2), to
 * roles as tuples (`Access.ts`, version 3 of a `Network`, 1 of the `Accounts`), and to hosts a network uses and instances
 * with a priority (version 4 of a `Network`). Each object runs them when it starts,
 * before it serves a call, and marks its storage (`storage`), so each runs once. After the first every server re-joins:
 * no old membership or pointer carries over.
 *
 * Remove it, and its calls in `Api.ts`, once the staging API has run it: the `Directory`, and every `Network`
 * object on staging woken once since the deploy (each network `mk instances --network <name>` lists, or any call to
 * it, wakes it). Only staging holds records from before; a self-hosted API starts from this code.
 */
import { type Grant, type OidcRule, type RuleId } from "@minekube/network/Access";
import { isNetworkIssuer } from "@minekube/network/Registry";
import { Array, Effect, Hash, Option, Record, String } from "effect";

/** What a migration needs of an object's storage. */
export interface Store<R> {
  readonly get: (key: string) => Effect.Effect<unknown, never, R>;
  readonly put: (key: string, value: unknown) => Effect.Effect<unknown, never, R>;
  readonly list: (options: { readonly prefix: string; readonly limit: number; readonly startAfter?: string }) => Effect.Effect<ReadonlyMap<string, unknown>, never, R>;
  readonly delete: (keys: Array<string>) => Effect.Effect<unknown, never, R>;
}

/** The storage version of a `Directory`, and what a `Network` and the `Accounts` write now. */
const directoryVersion = 2;
const networkVersion = 4;
const accountsVersion = 1;

/** Records listed and deleted at a time. */
const page = 128;

/** Deletes the records under `prefix` that `drop` picks, a page at a time. */
const sweep = <R>(store: Store<R>, prefix: string, drop: (value: unknown) => boolean) =>
  Effect.gen(function* () {
    let after: string | undefined;
    while (true) {
      const listed = yield* store.list({ prefix, limit: page, ...(after === undefined ? {} : { startAfter: after }) });
      const keys = [...listed.keys()];
      if (keys.length === 0) return;
      const dropped = Array.filter(keys, (key) => drop(listed.get(key)));
      if (dropped.length > 0) yield* store.delete(dropped);
      after = keys[keys.length - 1];
    }
  });

/** Runs `body` on the records under `prefix`, a page at a time. */
const eachPage = <R>(store: Store<R>, prefix: string, body: (page: ReadonlyMap<string, unknown>) => Effect.Effect<unknown, never, R>) =>
  Effect.gen(function* () {
    let after: string | undefined;
    while (true) {
      const listed: ReadonlyMap<string, unknown> = yield* store.list({ prefix, limit: page, ...(after === undefined ? {} : { startAfter: after }) });
      const keys = [...listed.keys()];
      if (keys.length === 0) return;
      yield* body(listed);
      after = keys[keys.length - 1];
    }
  });

/** Whether any record is under one of `prefixes`. */
const holds = <R>(store: Store<R>, prefixes: ReadonlyArray<string>) =>
  Effect.map(Effect.forEach(prefixes, (prefix) => store.list({ prefix, limit: 1 }), { concurrency: 1 }), (found) => Array.some(found, (listed) => listed.size > 0));

/** Runs `migrate` with the version the storage is at, unless it is at `version` already, then marks it. */
const once = <R>(store: Store<R>, version: number, migrate: (from: number) => Effect.Effect<unknown, never, R>) =>
  Effect.gen(function* () {
    const stored = yield* store.get("storage");
    const from = typeof stored === "number" ? stored : 0;
    if (from >= version) return;
    yield* migrate(from);
    yield* store.put("storage", version);
  });

const used = (value: unknown) => typeof value === "object" && value !== null && "usedBy" in value;

/**
 * The `Directory`: its old pointers (`key:<id>`, now `pointer:<id>`) and what deployed main kept of invites per key
 * (`invited:<id>`) go, so every key waits for a network again, and every invite used before (`usedBy`) goes, which the
 * old code let its key show again until it ran out.
 */
export const directory = <R>(store: Store<R>) =>
  once(store, directoryVersion, () => Effect.gen(function* () {
    yield* sweep(store, "key:", () => true);
    yield* sweep(store, "invited:", () => true);
    yield* sweep(store, "invite:", used);
  }));


/** What a `Network` kept of its members before (`member:`, `instance:`, and main's `granted:`), or since (`left:`). */
const memberRecords = ["member:", "instance:", "granted:", "left:"];

/** A trust rule as the `Network` stored it, before roles were tuples (`trust:<issuer> <subject>`). */
interface StoredTrust {
  readonly issuer: string;
  readonly audience: string;
  readonly subject: string;
  readonly match: "exact" | "prefix";
  readonly kind?: "network";
  readonly jwks?: OidcRule["jwks"];
  readonly labels?: OidcRule["labels"];
}

const isTrust = (value: unknown): value is StoredTrust =>
  typeof value === "object" && value !== null && "issuer" in value && "subject" in value && "match" in value && "audience" in value;

/** The id a migrated rule gets: its issuer, subject and match, hashed, so a rerun gives the same. */
const migratedId = (rule: StoredTrust): RuleId => `r${String.padStart((Hash.string(`${rule.issuer} ${rule.subject} ${rule.match}`) >>> 0).toString(16), 8, "0")}`;

/** What a stored trust rule becomes: the `join` subject that names it, and the OIDC rule, unless it is a network's servers. */
export interface Moved {
  /** The key the rule was stored under: what a member it admitted names (`rule`). */
  readonly key: string;
  readonly join: Grant["subject"];
  readonly rule?: { readonly id: RuleId; readonly rule: OidcRule };
}

/**
 * A trust rule as roles, never wider than it was: a network's issuer (`kind: "network"`) for every server of that network
 * (the prefix `""`) becomes `join` for the servers of that network (its labels are not kept: a role holds none). One
 * that named some of its servers only (one server, or a prefix) has no role as narrow, so it goes: the network grants
 * that network's servers again (`mk access`), as `infra/AGENTS.md` says. Any other rule is an OIDC rule with an id
 * and `join` for it.
 */
export const moveTrust = ({ key, rule }: { readonly key: string; readonly rule: StoredTrust }): Option.Option<Moved> => {
  if (rule.kind === "network") {
    const url = URL.parse(rule.issuer);
    const name = url !== null && isNetworkIssuer(rule.issuer) ? String.slice("/n/".length)(url.pathname) : undefined;
    const everyServer = rule.match === "prefix" && rule.subject === "";
    return name === undefined || !everyServer ? Option.none() : Option.some({ key, join: `servers:${name}` });
  }
  const id = migratedId(rule);
  const same = {
    issuer: rule.issuer,
    audience: rule.audience,
    ...(rule.jwks === undefined ? {} : { jwks: rule.jwks }),
    ...(rule.labels === undefined ? {} : { labels: rule.labels }),
  };
  return Option.some({
    key,
    join: `oidc:${id}`,
    rule: { id, rule: rule.match === "exact" ? { ...same, subject: rule.subject } : { ...same, subjectPrefix: rule.subject } },
  });
};

/** What a `Network` needs of the permission engine to write what the move makes of its records. */
export interface Roles<R> {
  /** Gives `grants` (idempotent). */
  readonly give: (grants: ReadonlyArray<Grant>) => Effect.Effect<unknown, never, R>;
}

/**
 * What a `Network` of version 3 holds that version 4 reads differently. Each host it granted, an admin did it for the
 * network, so the network uses it now (`uses`, its half of the grant), as a grant was before it took two halves; each
 * managed instance gets the `priority` 0 and the `createdAt` its `since` says, the nearest it knows.
 */
const hostsAndPriorities = <R>({ store, roles }: { readonly store: Store<R>; readonly roles: Roles<R> }) =>
  Effect.gen(function* () {
    const hosts = yield* store.list({ prefix: "host:", limit: 1000 });
    yield* roles.give(Array.map([...hosts.keys()], (key): Grant => ({ role: "uses", subject: `host:${String.slice("host:".length)(key)}` })));
    yield* eachPage(store, "managed:", (listed) =>
      Effect.forEach([...listed], ([key, slot]) => {
        if (typeof slot !== "object" || slot === null || "gone" in slot || "createdAt" in slot) return Effect.void;
        const since = "since" in slot && typeof slot.since === "number" ? slot.since : 0;
        return store.put(key, { ...slot, priority: 0, createdAt: since });
      }, { concurrency: 1, discard: true }));
  });

/**
 * A `Network`: its old members (`member:<id>`, now `membership:<id>`), what they reported (`instance:<id>`) and what
 * main granted them (`granted:<id>`) go. A network that had any is marked taken (`used`) first, so no account takes
 * it (`create`) once nothing of its members is stored, also when the object stops midway.
 *
 * Then its roles become tuples: the account that owned it (`owner`) is its `owner` (and stays the `founder`, whose free
 * hosting counts), each trust rule (`trust:`) is an OIDC rule (`oidc:<id>`) with a `join` for it, or a `join` for a
 * network's servers, and each membership that a rule let in names that role instead (`rule`). Rerun after a stop, it
 * gives the same.
 */
export const network = <R>({ store, roles }: { readonly store: Store<R>; readonly roles: Roles<R> }) =>
  once(store, networkVersion, (from) => Effect.gen(function* () {
    if (from < 2) {
      if (yield* holds(store, memberRecords)) yield* store.put("used", true);
      for (const prefix of ["member:", "instance:", "granted:"]) yield* sweep(store, prefix, () => true);
    }
    // Version 3 has its roles as tuples already: a membership's `rule` names its role, which only this move rewrites.
    if (from < 3) yield* rolesFromRecords({ store, roles });
    if (from < 4) yield* hostsAndPriorities({ store, roles });
  }));

/** A `Network` of version 2 or older: its owner and trust rules become roles, and what a member's rule names follows. */
const rolesFromRecords = <R>({ store, roles }: { readonly store: Store<R>; readonly roles: Roles<R> }) =>
  Effect.gen(function* () {
    const owner = yield* store.get("owner");
    if (typeof owner === "object" && owner !== null && "id" in owner && typeof owner.id === "string") {
      yield* roles.give([{ role: "owner", subject: `account:${owner.id}` }]);
      yield* store.put("founder", owner);
      yield* store.delete(["owner"]);
    }
    const trusts = yield* store.list({ prefix: "trust:", limit: 1000 });
    const moved = Array.getSomes(Array.map([...trusts], ([key, rule]) => (isTrust(rule) ? moveTrust({ key: String.slice("trust:".length)(key), rule }) : Option.none())));
    for (const { rule } of moved) if (rule !== undefined) yield* store.put(`oidc:${rule.id}`, rule.rule);
    yield* roles.give(Array.map(moved, ({ join }): Grant => ({ role: "join", subject: join })));
    const byKey = Record.fromEntries(Array.map(moved, ({ key, join }) => [key, join] as const));
    yield* eachPage(store, "membership:", (listed) =>
      Effect.forEach([...listed], ([key, member]) => {
        if (typeof member !== "object" || member === null || !("rule" in member) || typeof member.rule !== "string") return Effect.void;
        const { rule, ...rest } = member;
        const join = Record.get(byKey, rule);
        return store.put(key, Option.isSome(join) ? { ...rest, rule: join.value } : rest);
      }, { concurrency: 1, discard: true }));
    // Last: a stop before it leaves the rules to move again.
    yield* sweep(store, "trust:", () => true);
  });

/** An account that owns a network, as the `Accounts` kept it (`owns:<account>:<network>`). */
export interface Owning {
  readonly account: string;
  readonly network: string;
}

/**
 * The `Accounts`: the networks an account owns (`owns:<account>:<network>`) become the reverse index of the owners, all of
 * them in one delivery to the index (`index.move`, which the index takes whole or not at all, and skips when it has it),
 * and go once it did; and the names of the accounts get their own index (`name:<lowercase name>`, for `GET
 * /v1/players/:name`). The rows are what the networks' own outboxes deliver, so a network that delivers them later changes
 * nothing (the index skips them).
 */
export const accounts = <R>({ store, index }: { readonly store: Store<R>; readonly index: { readonly move: (owning: ReadonlyArray<Owning>) => Effect.Effect<unknown, never, R> } }) =>
  once(store, accountsVersion, () => Effect.gen(function* () {
    const owning: Array<Owning> = [];
    const keys: Array<string> = [];
    yield* eachPage(store, "owns:", (listed) =>
      Effect.sync(() => {
        for (const key of listed.keys()) {
          // `owns:<account>:<network>`: an account id and a network name have no colon.
          const [account, network] = String.split(":")(String.slice("owns:".length)(key));
          keys.push(key);
          if (account !== undefined && network !== undefined) owning.push({ account, network });
        }
      }));
    yield* index.move(owning);
    for (const chunk of Array.chunksOf(keys, page)) yield* store.delete(chunk);
    yield* eachPage(store, "account:", (listed) =>
      Effect.forEach([...listed], ([key, account]) =>
        typeof account === "object" && account !== null && "name" in account && typeof account.name === "string"
          ? store.put(`name:${String.toLowerCase(account.name)}`, String.slice("account:".length)(key))
          : Effect.void, { concurrency: 1, discard: true }));
  }));
