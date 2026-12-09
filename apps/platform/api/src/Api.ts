import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Workers from "@cloudflare/workers-types";
import * as Roles from "@minekube/network/Access";
import * as HostsWire from "@minekube/network/Hosts";
import * as LabelSelector from "@minekube/network/LabelSelector";
import * as Wire from "@minekube/network/Instances";
import { apex, maxRoutes, type PutRoute } from "@minekube/network/Routes";
import {
  type Assignment,
  type Bundle,
  type BundleSource,
  FromConnector,
  FromRegistry,
  type Instance,
  invitePrefix,
  issuerOf,
  proof,
  proofHeaders,
  type Operator,
  NetworkName,
  Operators,
  type Player,
  RelayInfo,
  reservedNetworks,
  type Revision,
  type Route,
  type Session,
} from "@minekube/network/Registry";
import {
  Account,
  AccountToken,
  AdminToken,
  BadRequest,
  Caller,
  Forbidden,
  Host,
  HostToken,
  LoginServer,
  LoginToken,
  Manager,
  type Managing,
  Member,
  MemberOrOwner,
  NetworkMember,
  NotFound,
  Refusals,
  MinekubeApi,
  RelayToken,
  SignedByInstance,
  Signer,
  TooManyRequests,
  Unauthorized,
} from "@minekube/network/MinekubeApi";
import { Outbox as PermissionsOutbox, Sqlite, type Tuple as PermissionsTuple } from "@minekube/permissions";
import { renamedFrom } from "alchemy/Rename";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Array, Clock, Config, Context, Deferred, Effect, Equal, ErrorReporter, Hash, Layer, Option, Order, Path, Predicate, Record, Redacted, Schema, String } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Etag, HttpPlatform, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiMiddleware } from "effect/http-api";
import * as Access from "./Access.ts";
import * as Accounts from "./Accounts.ts";
import * as HostIndex from "./HostIndex.ts";
import * as Identity from "./Identity.ts";
import * as Instances from "./Instances.ts";
import { type Grant } from "./Joins.ts";
import * as Joins from "./Joins.ts";
import * as Managed from "./Managed.ts";
import * as Membership from "./Membership.ts";
import * as Migrate from "./Migrate.ts";
import * as Revisions from "./Revisions.ts";
import * as Routes from "./Routes.ts";

// The Minekube API: the registry (which instance belongs to which network, and how to reach the instances of a
// network), deployments, accounts and each network as an issuer. See docs/connector.md. The Worker holds no state and checks who is asking; each Durable Object owns its
// state alone, and the Worker calls each one directly, never one object through another.

const encodeMessage = Schema.encodeEffect(Schema.fromJsonString(FromRegistry));
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(FromConnector));
// What the API sends is its own Schema's type, so encoding it cannot fail.
const send = (socket: Cloudflare.WebSocket, message: FromRegistry) =>
  Effect.flatMap(Effect.orDie(encodeMessage(message)), (text) => socket.send(text));

/**
 * The bundles of every network's revisions, content-addressed per network (`bundleKey`): an instance reads only its
 * own network's, and a bundle uploaded again is stored once.
 */
export const BundleBucket = Cloudflare.R2.Bucket("Bundles");

/** Where a bundle of `network` with `digest` lies in `BundleBucket`. */
const bundleKey = (network: string, digest: string) => `networks/${network}/bundles/${digest}`;

/** The largest bundle `mk deploy` uploads. */
const maxBundleBytes = 25 * 1024 * 1024;

/** How a network's object refuses a change to its instances: a tag and the reason. */
type Turned = { readonly _tag: "Conflict" | "Occupied" | "OverQuota" | "NoHost" | "Unsupported" | "NotFound"; readonly reason: string; readonly limit?: Wire.QuotaLimit };

/** The API's refusal for each of the object's. */
type RefusalOf<R extends Turned> = R extends { readonly _tag: "Conflict" } ? Wire.Conflict
  : R extends { readonly _tag: "Occupied" } ? Wire.Occupied
  : R extends { readonly _tag: "OverQuota" } ? Wire.OverQuota
  : R extends { readonly _tag: "NoHost" } ? Wire.NoHost
  : R extends { readonly _tag: "Unsupported" } ? Wire.Unsupported
  : NotFound;

/** The refusal the object of `network` answered, as the API sends it: the same tag, as JSON. */
function refusal<R extends Turned>(refused: R, network: string): Effect.Effect<never, RefusalOf<R>>;
function refusal(refused: Turned, network: string): Effect.Effect<never, Wire.Conflict | Wire.Occupied | Wire.OverQuota | Wire.NoHost | Wire.Unsupported | NotFound> {
  switch (refused._tag) {
    case "Conflict":
      return Effect.fail(Wire.Conflict.make({ reason: refused.reason }));
    case "Occupied":
      return Effect.fail(Wire.Occupied.make({ reason: refused.reason }));
    case "OverQuota":
      return Effect.fail(Wire.OverQuota.make(refused.limit === undefined ? { reason: refused.reason } : { reason: refused.reason, limit: refused.limit }));
    case "NoHost":
      return Effect.fail(Wire.NoHost.make({ network, reason: refused.reason }));
    case "Unsupported":
      return Effect.fail(Wire.Unsupported.make({ reason: refused.reason }));
    case "NotFound":
      return Effect.fail(NotFound.make({ reason: refused.reason }));
  }
}

/**
 * `MINEKUBE_DEFAULT_HOST`: the host the API grants every network an account makes, with `grant`, for at most
 * `perAccount` networks of one account. With `unowned`, also every network no account owns, which only an admin
 * names, with the same grant and no limit: the API on a developer's machine, whose one host runs them all.
 * Self-hosters name their own host, or none.
 */
const DefaultHost = Schema.Struct({
  host: Schema.String,
  grant: Wire.Grant,
  perAccount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unowned: Schema.optionalKey(Schema.Boolean),
});

/** Requests to the instance endpoints one member or account may make per `throttlePeriod` seconds. */
const throttleLimit = 100;
const throttlePeriod = 10;

/**
 * Requests for players' networks (`GET /v1/logins/:player`) one login server may make per `throttlePeriod` seconds
 * in all: a hub asks for each player who joins and every few seconds for each who logs in to mk.
 */
const loginThrottleLimit = 1000;

/** At most this many of a player's networks go to a login server, by name: what a dialog holds. */
const playerNetworksLimit = 50;

/** How long a claim code is good for; a new one follows. */
const codeLifetime = 15 * 60_000;

/** The header the Worker passes a checked instance id in, and the network's relays to `Network`. */
const relaysHeader = "x-minekube-relays";
/** The relays the Worker passes a network's control channel, as JSON. */
const RelaysJson = Schema.fromJsonString(Schema.Array(RelayInfo));
const networkHeader = "x-minekube-network";
/** The header the Worker passes a key's admission in, as the directory's pointer named it when it located the key. */
const epochHeader = "x-minekube-epoch";

/** An invite to a network as the directory keeps it, under the digest of its token. */
type StoredInvite = Membership.Invite;

/** How long an invite works when `mk network invite` names no time. */
const inviteLifetime = 3600_000;

/** Unused invites a network may have at once. */
const maxInvites = 100;

/** Invites that ran out the directory forgets per new invite, so none waits on a long cleanup. */
const inviteCleanup = 100;

/** An object's storage, as the one-off migration reads it (`Migrate.ts`). */
const stored = (storage: Cloudflare.DurableObjectState["Service"]["storage"]): Migrate.Store<RuntimeContext> => ({
  get: (key) => storage.get(key),
  put: (key, value) => storage.put(key, value),
  list: (options) => storage.list(options),
  delete: (keys) => storage.delete(keys),
});

/** The key under which an invite is found by when it runs out: times sort as text with a fixed width. */
const inviteExpiry = (expiresAt: number, digest: string) => `inviteExpiry:${String.padStart(`${expiresAt}`, 15, "0")}:${digest}`;

/** The claim of a host id (`hostclaim:<id>` in the `Accounts`): when it was made, and once deleted, when and whose it was. */
interface HostClaim {
  readonly createdAt: number;
  readonly deleted?: { readonly at: number; readonly owner?: string };
}

/** What a claim of a host id came to (`hostClaim`). */
type HostClaimed =
  | { readonly _tag: "Created"; readonly createdAt: number; readonly owner?: string }
  | { readonly _tag: "Adopted"; readonly createdAt: number }
  | { readonly _tag: "Exists"; readonly createdAt: number; readonly owner?: string }
  | { readonly _tag: "Limit"; readonly max: number }
  | { readonly _tag: "Retired" };

/** A decision of `hostClaim`: what it answers, and what it writes of the host's owner. */
const claimed = (result: HostClaimed, change: { readonly adds: ReadonlyArray<Roles.Grant>; readonly removes: ReadonlyArray<Roles.Grant> } = { adds: [], removes: [] }) => ({ result, change });

interface Pending {
  readonly id: string;
  readonly code: string;
  readonly expiresAt: number;
}

/**
 * Which network each key is in, claim codes, invites, and Minekube's relays. One object for everything: claims and
 * relay announcements are rare, and each lookup is one read. An instance without a network keeps its control channel
 * here and gets a code (`Unclaimed`); once a network admitted it, `admitted` tells it (`Joined`), and it connects
 * again, to its `Network`.
 *
 * Which network a key is in is decided here, by its pointer (`Membership.Pointer`): entering a network (`begin`)
 * points the key there with a new epoch, and the network admits it with that epoch. A network counts a key as its
 * member only by the admission the pointer names (`Network.admit`), so a key is in at most one network, and every
 * network it entered before is on its `leaving` list until that network let it go (`left`). A step the Worker did not
 * finish, as when it failed halfway, stays on the list, and the key's next connection, request or join finishes it.
 */
export class Directory extends Cloudflare.DurableObject<Directory>()(
  "Directory",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // Alchemy's two phases: the class sets up once, then returns the Effect each instance runs.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the Durable Object API takes an Effect of an Effect.
    return Migrate.directory(stored(state.storage)).pipe(Effect.andThen(Effect.sync(() => {
      const storage = state.storage;

      /** Gives a waiting instance a fresh code and wakes the object when it runs out. */
      const issue = Effect.fn(function* (socket: Cloudflare.WebSocket, id: string) {
        const now = yield* Clock.currentTimeMillis;
        const pending: Pending = { id, code: Instances.newCode(), expiresAt: now + codeLifetime };
        yield* storage.put(`code:${pending.code}`, pending);
        socket.serializeAttachment(pending);
        yield* send(socket, { _tag: "Unclaimed", code: pending.code, expiresAt: pending.expiresAt });
        const alarm = yield* storage.getAlarm();
        if (alarm === null || alarm > pending.expiresAt) yield* storage.setAlarm(pending.expiresAt);
      });

      const forget = Effect.fn(function* (socket: Cloudflare.WebSocket) {
        const pending = socket.deserializeAttachment<Pending>();
        if (pending !== null) yield* storage.delete(`code:${pending.code}`);
      });

      const pointer = (id: string) => Effect.map(storage.get<Membership.Pointer>(`pointer:${id}`), (stored) => stored ?? Membership.nowhere);

      /** Keeps the key's new pointer, and forgets the invites it used up. */
      const keep = Effect.fn(function* (id: string, next: Membership.Pointer, usedUp: ReadonlyArray<string>) {
        yield* storage.put(`pointer:${id}`, next);
        if (usedUp.length > 0) yield* storage.delete(Array.map(usedUp, (digest) => `invite:${digest}`));
      });

      /** Sends a waiting instance of `id` to the network that admitted it. */
      const sendOn = Effect.fn(function* (id: string, network: string) {
        for (const socket of yield* state.getWebSockets(id)) {
          // One sent on already, by an admission at the same time, is closing.
          if (socket.deserializeAttachment<Pending>() === null) continue;
          yield* forget(socket);
          socket.serializeAttachment(null);
          yield* send(socket, { _tag: "Joined", network });
          yield* socket.close(4001, "Joined a network");
        }
      });

      return {
        /**
         * Where `id` is: the network it is in, if any, by which admission, the networks it is still to leave, and the
         * relays every instance must accept.
         */
        locate: (id: string) =>
          Effect.gen(function* () {
            const { network, epoch, leaving, admitted } = yield* pointer(id);
            const relays = [...(yield* storage.list<RelayInfo>({ prefix: "relay:" })).values()];
            return { network, epoch, leaving, admitted: admitted === true, relays };
          }),

        relays: () => Effect.map(storage.list<RelayInfo>({ prefix: "relay:" }), (relays) => [...relays.values()]),

        announceRelay: (relay: RelayInfo) => storage.put(`relay:${relay.id}`, relay),

        /**
         * The key of the instance waiting with `code`, if the code still works. The Worker has it enter a network
         * (`begin`), and `admitted` sends it on.
         */
        waiting: (code: string) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const pending = yield* storage.get<Pending>(`code:${String.toUpperCase(code)}`);
            return pending === undefined || pending.expiresAt < now ? undefined : pending.id;
          }),

        /**
         * Keeps an invite by its token's digest, unless its network has `maxInvites` unused ones already; first
         * forgets some that ran out.
         */
        invite: (digest: string, invite: StoredInvite) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const due = yield* storage.list<{ readonly network: string; readonly digest: string }>({
              prefix: "inviteExpiry:",
              end: inviteExpiry(now, ""),
              limit: inviteCleanup,
            });
            for (const [key, { network, digest }] of due) yield* storage.delete([key, `invite:${digest}`, `networkInvite:${network}:${digest}`]);
            if ((yield* storage.list({ prefix: `networkInvite:${invite.network}:`, limit: maxInvites })).size >= maxInvites) {
              return { _tag: "TooManyInvites" as const, max: maxInvites };
            }
            yield* storage.put({
              [`invite:${digest}`]: invite,
              [`networkInvite:${invite.network}:${digest}`]: invite.expiresAt,
              [inviteExpiry(invite.expiresAt, digest)]: { network: invite.network, digest },
            });
            return { _tag: "Invited" as const };
          }),

        /**
         * Uses the invite whose token has `digest` for the key `id`, and answers its labels. It no longer counts
         * against the network's unused invites, and no other key can use it; `id` may show it again until a network
         * admitted it by it, or the admission it was shown for ended (`Membership`), so a join that failed before is
         * asked again.
         */
        useInvite: (digest: string, id: string, network: string) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const invite = yield* storage.get<StoredInvite>(`invite:${digest}`);
            if (invite === undefined || !Membership.usable(invite, id, network, now)) return { _tag: "UnknownInvite" as const };
            yield* storage.put(`invite:${digest}`, { ...invite, usedBy: id });
            yield* storage.delete(`networkInvite:${network}:${digest}`);
            return { _tag: "Invited" as const, labels: invite.labels ?? {} };
          }),

        /**
         * Points the key `id` at `network` by a new admission, the commit point of every join (`Membership.begin`),
         * asked with the invite of digest `invite`, if any. Answers the admission's epoch, the networks the key is to
         * leave, and whether it was in `network` already.
         */
        begin: (id: string, network: string, invite?: string) =>
          Effect.gen(function* () {
            const before = yield* pointer(id);
            const begun = Membership.begin(before, network, invite);
            yield* keep(id, begun.pointer, begun.usedUp);
            return { epoch: begun.epoch, leaving: begun.leaving, same: begun.same };
          }),

        /**
         * The admission `epoch` of `id` into `network` again, past `floor`, the latest one that network knows: its new
         * epoch, or `undefined` when another join came since (`Membership.rebase`).
         */
        rebase: (id: string, network: string, epoch: number, floor: number) =>
          Effect.gen(function* () {
            const current = yield* pointer(id);
            const rebased = Membership.rebase(current, network, epoch, floor);
            if (rebased !== undefined) yield* storage.put(`pointer:${id}`, rebased);
            return rebased?.epoch;
          }),

        /**
         * The network admitted `id` by `epoch`: unless another join came since, a waiting instance goes there, and the
         * invite it showed is used up. Whether it was still this admission.
         */
        admitted: (id: string, network: string, epoch: number) =>
          Effect.gen(function* () {
            const current = yield* pointer(id);
            const done = Membership.admitted(current, network, epoch);
            if (done === undefined) return false;
            yield* keep(id, done.pointer, done.usedUp);
            yield* sendOn(id, network);
            return true;
          }),

        /**
         * Takes `id` out of `network` if its admission there is `epoch`, as that network let it go or never admitted
         * it: the network goes on its leaving list, the invite of that admission is used up, and its instance waits for
         * a network when it connects again. Answers the networks the key is to leave.
         */
        drop: (id: string, network: string, epoch: number) =>
          Effect.gen(function* () {
            const current = yield* pointer(id);
            const dropped = Membership.drop(current, network, epoch);
            if (dropped === undefined) return current.leaving;
            yield* keep(id, dropped.pointer, dropped.usedUp);
            return dropped.pointer.leaving;
          }),

        /** `network` let `id` go by `epoch`: off its leaving list. */
        left: (id: string, network: string, epoch: number) =>
          Effect.gen(function* () {
            const current = yield* pointer(id);
            const next = Membership.left(current, network, epoch);
            if (next.leaving.length !== current.leaving.length) yield* storage.put(`pointer:${id}`, next);
          }),

        /**
         * Forgets the pointer of `id`, as `network` may forget the key it retired by `epoch` (`Network.observe`), while
         * the pointer is still at that admission (`Membership.forgets`), and answers how it stands now
         * (`Membership.forgetting`), for `Network.forgotten`. New: the Worker calls it one deploy later
         * (`apps/platform/api/AGENTS.md`).
         */
        forget: (id: string, network: string, epoch: number) =>
          // Read and deleted in one transaction: a join of the key meanwhile moves its pointer past `epoch`, and stays.
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const current = yield* txn.get<Membership.Pointer>(`pointer:${id}`);
              if (current !== undefined && Membership.forgets(current, network, epoch)) yield* txn.delete(`pointer:${id}`);
              return Membership.forgetting(current, network, epoch);
            })
          ).pipe(Effect.orDie),

        /**
         * The control channel of an instance without a network (its id checked by the Worker), or whose network has
         * yet to admit it: it waits here, with a code, until a network admitted it (`admitted`). Only while the pointer
         * is still as the Worker located it (`Membership.waits`); otherwise it is closed at once, to connect again.
         */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const id = request.headers[proofHeaders.id];
          const located = Number(request.headers[epochHeader] ?? "0");
          for (const earlier of yield* state.getWebSockets(id)) {
            yield* forget(earlier);
            yield* earlier.close(4000, "Replaced by a newer connection");
          }
          const [response, socket] = yield* Cloudflare.upgrade({ tags: [id] });
          const current = yield* pointer(id);
          if (Membership.waits(current, located)) {
            yield* issue(socket, id);
          } else {
            socket.serializeAttachment(null);
            yield* socket.close(4001, "Joined a network");
          }
          return response;
        }),

        /** New codes for the instances whose code ran out; then wakes again for the earliest code left. */
        alarm: () =>
          Effect.gen(function* () {
            const sockets = yield* state.getWebSockets();
            const waiting = Array.flatMap(sockets, (socket) => {
              const pending = socket.deserializeAttachment<Pending>();
              return pending === null ? [] : [{ socket, ...pending }];
            });
            const now = yield* Clock.currentTimeMillis;
            const { due, next } = Instances.codesDue(waiting, now);
            for (const { socket, id } of due) {
              yield* forget(socket);
              yield* issue(socket, id);
            }
            const alarm = yield* storage.getAlarm();
            if (next !== undefined && (alarm === null || alarm > next)) yield* storage.setAlarm(next);
          }),

        webSocketClose: Effect.fn(function* (socket: Cloudflare.WebSocket, code: number, reason: string) {
          yield* forget(socket);
          yield* socket.close(code === 1005 ? 1000 : code, reason);
        }),

        webSocketError: Effect.fn(function* (socket: Cloudflare.WebSocket) {
          yield* forget(socket);
        }),
      };
    })));
  }),
) {}

/** The status a `Network` answers a control channel of a key it let go with (`Membership.standing`, `gone`). */
const notMember = 409;

/** The status a `Network` answers a control channel of a key whose admission is yet to admit it with (`pending`). */
const admitting = 425;

/** An OIDC rule's record in its network: `oidc:<id>`. */
const ruleKeyPrefix = "oidc:";

/** How a member that never connected looks: no labels of its own, nothing reported, offline. */
const unreported = (id: string): Instances.Stored => ({
  id,
  labels: {},
  platform: "",
  version: "",
  load: { ready: false, players: 0, maxPlayers: 0 },
  addrs: [],
  seenAt: 0,
});

/**
 * The header the Worker names a host in, once its own key's token checked out (`Identity.hostToken`): its socket is the
 * host's, not an instance's control channel. The Worker sets it only on the host route and drops it everywhere else.
 */
const hostHeader = "x-minekube-host";

/** The tag of a host's socket in its network. Members' sockets are tagged with their 64-hex id, so never the same. */
const hostTag = (host: string) => `host:${host}`;

/** A host socket's attachment until the host said what it serves (`Capabilities`); then its tag (`hostTag`). */
const hostPending = (host: string) => `host-pending:${host}`;

/** The host whose socket has `attachment`; `undefined` for an instance's control channel, or a socket let go. */
const hostOf = (attachment: string | null) => {
  if (attachment === null) return undefined;
  for (const prefix of ["host:", "host-pending:"]) if (String.startsWith(attachment, prefix)) return String.slice(attachment, prefix.length);
  return undefined;
};

/** workerd's global, which the Workers types declare only for a Worker's own entry: a ping and the answer the runtime gives itself. */
declare const WebSocketRequestResponsePair: typeof Workers.WebSocketRequestResponsePair;

/** The socket closes with this when the network no longer grants its host. */
const revoked = 4003;

const encodeToHost = Schema.encodeEffect(Schema.fromJsonString(Wire.ToHost));
const decodeCapabilities = Schema.decodeUnknownEffect(Schema.fromJsonString(Wire.Capabilities));
// What the API sends a host is its own Schema's type, so encoding it cannot fail.
const tellHostSocket = (socket: Cloudflare.WebSocket, message: Wire.ToHost) =>
  Effect.flatMap(Effect.orDie(encodeToHost(message)), (text) => socket.send(text));

/** The longest a long-poll (`get` or `watch` with `after`) waits, in seconds. */
const longestWait = 25;

/**
 * How many of the network's changes back a list long-poll can tell what left the list (`removed:<rv>`): one whose
 * `after` is older is answered at once, with the list as it is.
 */
const removalLog = 1000;

/**
 * The record of what left the list at the change `version`, by labels a selector no longer finds; versions sort as
 * text with a fixed width. Whatever leaves the list writes one: a member let go, an instance whose labels changed, and
 * a slot that becomes a tombstone once its host saw it gone (`observe`), which also deletes its `input:<name>`.
 */
const removedKey = (version: number) => `removed:${String.padStart(`${version}`, 15, "0")}`;

/** What left the list: the labels a selector picked it by. */
interface Removal {
  readonly labels: LabelSelector.Labels;
}

/**
 * A change computed from a read the network moved past before it committed: another change committed between, as an
 * event can run while this one waits (a storage call, or Effect yielding to the runtime). Computed again from a new
 * read (`atomically`).
 */
class Stale extends Schema.TaggedError<Stale, { readonly brand: unique symbol }>()("Stale", {}) {}
const isStale = Schema.is(Stale);

/**
 * Runs `unit`, which reads, computes a change and commits it, again from a new read while its commit finds the
 * network moved past its read (`Stale`). Whatever it does after its commit never runs twice: only a commit fails so.
 */
const atomically = <A, E, R>(unit: Effect.Effect<A, E, R>) =>
  unit.pipe(
    Effect.retry({ while: isStale, times: 50 }),
    Effect.catchIf((error): error is Extract<E, Stale> => isStale(error), (error) => Effect.die(error)),
  );

/** How a member that joined by itself was last shown (`shown:<id>`): its record's fingerprint, and when that changed. */
interface Shown {
  readonly view: number;
  readonly resourceVersion: number;
}

const withoutInput = (spec: Wire.Spec): Wire.Spec => {
  const { input: _, ...rest } = spec;
  return rest;
};

/** A slot as the network stores it (`managed:<name>`): without its spec's input, which waits under `input:<name>`. */
const bare = (slot: Managed.Slot): Managed.Slot => ({ ...slot, spec: withoutInput(slot.spec) });

/**
 * The records that store `slot`: without its input, which goes under `input:<name>` when the slot carries one. A slot
 * read without its input leaves the one stored as it is.
 */
const slotRecord = (slot: Managed.Slot) =>
  slot.spec.input === undefined
    ? { [`managed:${slot.name}`]: bare(slot) }
    : { [`managed:${slot.name}`]: bare(slot), [`input:${slot.name}`]: slot.spec.input };

/** The records that store `slot` and its input, and the keys to delete, for a change that may give it another spec. */
const withInput = (slot: Managed.Slot) => ({ records: slotRecord(slot), removed: slot.spec.input === undefined ? [`input:${slot.name}`] : [] });

/**
 * A record as the API shows it, as a structural hash, but for what a stamp leaves out: its `resourceVersion` and a
 * managed instance's input.
 */
const fingerprint = (record: Wire.InstanceRecord) => Hash.hash(record._tag === "Managed" ? { ...record, resourceVersion: 0, spec: withoutInput(record.spec) } : record);

/** The earliest of `times`, if any. */
const earliest = (times: ReadonlyArray<number | undefined>) => {
  const known = Array.filter(times, Predicate.isNotUndefined);
  return Array.isReadonlyArrayNonEmpty(known) ? Math.min(...known) : undefined;
};

/** When a member online now goes offline by time alone, as nothing more comes from it (`Instances.offlineAfter`). */
const offlineAt = (member: Seen | undefined) => (member?.instance.online === true ? member.stored.seenAt + Instances.offlineAfter : undefined);

const isKeyId = (ref: string) => /^[0-9a-f]{64}$/u.test(ref);

/** A member as the network sees it: its membership, how it looks to relays, what it reported. */
interface Seen {
  readonly id: string;
  readonly membership: Membership.Membership;
  readonly instance: Instance;
  readonly stored: Instances.Stored;
}

/** What a change of a managed instance answers the Worker: the key it unbound, which the directory lets go. */
interface Unbound {
  readonly id: string;
  readonly epoch: number;
}

/** A key the network retired from its managed instance `name`, which it may forget (`Network.forgotten`). */
interface Retiree extends Unbound {
  readonly name: string;
}

const unboundOf = (retired: Managed.Retired | undefined): { readonly retired?: Unbound } =>
  retired === undefined ? {} : { retired: { id: retired.id, epoch: retired.epoch } };

/**
 * What a change of the slot `name` from `before` to `after` writes to the token index, in the same commit:
 * `enroll:<digest>` names the instance whose token it is, for as long as the slot holds that token, so a join finds the
 * instance by the token's digest alone (`Network.enrollment`).
 */
const tokenIndex = (name: string, before: Managed.Stored | undefined, after: Managed.Stored | undefined): { readonly records: { readonly [key: string]: string }; readonly removed: ReadonlyArray<string> } => {
  const was = Managed.tokenOf(before);
  const now = Managed.tokenOf(after);
  if (was === now) return { records: {}, removed: [] };
  return { records: now === undefined ? {} : { [`enroll:${now}`]: name }, removed: was === undefined ? [] : [`enroll:${was}`] };
};

/**
 * The record of a key a change of the managed instance `name` retired, kept while the network may forget it later
 * (`Managed.forgettable`): only for an instance without volumes, whose key lived and died with it.
 */
const retiredRecord = (name: string, retired: Managed.Retired | undefined) =>
  retired === undefined || !retired.volumeless ? {} : { [`retired:${name}:${retired.id}`]: retired };

/**
 * One network: its members, the roles and OIDC rules that let keys in, what its instances last reported, and their control
 * channels; its managed instances (`managed:<name>`, `Managed.ts`), their volumes (`volume:<name>`), the hosts it
 * granted (`host:<id>`) and their sockets, which get the managed instances' desired state. Hibernates between reports.
 * An instance is online while its channel is open and spoke within 30 s.
 *
 * A key is a member while its `membership:` record exists, and everything follows from it: the key set (`members`),
 * routes, and whether a control channel is taken at all. Each membership is by one admission, the epoch the
 * `Directory` gave it, and the network remembers the latest admission it let go (`left:<id>`): an admission it let go
 * or one older than the member's never admits the key again, whichever call comes first (`Membership.Seat`). So a
 * server that was let go can connect again as fast as it likes; it is refused. `left:` records stay after the key is
 * gone, one small record per key the network ever let go, for an admission's late step.
 *
 * A managed instance is a fenced seat over that membership: at most one key per name and generation, bound in the
 * transaction that admits it, and let go in the one that unbinds it (a new generation, a delete). Every change of a
 * managed instance stamps the network's counter `rv` as its `resourceVersion`, and wakes the long-polls.
 */
export class Network extends Cloudflare.DurableObject<Network>()(
  "Network",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // Alchemy's two phases: the class sets up once, then returns the Effect each instance runs.
    // Suspended: the class sets up at plan, where `state` has no id; each object reads it as it starts.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the Durable Object API takes an Effect of an Effect.
    return Effect.suspend(() => Access.open({ database: state.raw.storage, id: state.id.toString(), owns: (object) => object.type === "network", outbox: true })).pipe(
      Effect.orDie,
      // The roles move into the engine as this object starts (`Migrate.network`): in one transaction, under the network's name.
      Effect.tap((permissions) =>
        Migrate.network({
          store: stored(state.storage),
          roles: {
            give: (adds) =>
              Effect.gen(function* () {
                const name = state.id.name ?? (yield* state.storage.get<string>("name"));
                if (name === undefined) return yield* Effect.die("A network's name is unknown, so its roles cannot move into the engine yet");
                yield* state.storage.transaction(() => Access.write(permissions, Access.networkScope(name), { adds, removes: [] })).pipe(Effect.orDie);
              }),
          },
        })),
      // Whether the outbox holds changes the account object's index has yet to take (`pending`): the owners' roles.
      Effect.flatMap((permissions) =>
        permissions.shard.outbox.pending(1).pipe(Effect.orDie, Effect.map((waiting) => ({ permissions, backlog: { value: waiting.length > 0 } })))),
      Effect.map(({ permissions, backlog }) => {
      const storage = state.storage;

      /** Completes on the next change of a managed instance, for the long-polls waiting for one. */
      const changes = { next: Deferred.makeUnsafe<void>() };
      const changed = Effect.sync(() => {
        const done = changes.next;
        changes.next = Deferred.makeUnsafe<void>();
        Deferred.doneUnsafe(done, Effect.void);
      });

      /** When a change happens now: the time, and the network's next `resourceVersion`, which the change stamps. */
      const at = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const version = ((yield* storage.get<number>("rv")) ?? 0) + 1;
        return { now, version } satisfies Managed.At;
      });

      /**
       * Stores `records` and deletes `removed`, stamped with `version`, in one transaction, and wakes the long-polls.
       * `Stale` when the network is no longer where the change read it (`version` is not its next): a change in
       * between may have changed what this one read, so the change is computed again (`atomically`). So two changes
       * never share a version, and none writes over another from what it read before. `inside` runs in the same
       * transaction, after the checks: a change of roles (`Access.write`) is all of the change or none.
       */
      const commit = (version: number, records: { readonly [key: string]: unknown }, removed: ReadonlyArray<string> = [], inside?: Effect.Effect<unknown>) =>
        storage.transaction((txn) =>
          Effect.gen(function* () {
            if (((yield* txn.get<number>("rv")) ?? 0) !== version - 1) return yield* Stale.make({});
            if (removed.length > 0) yield* txn.delete([...removed]);
            yield* txn.put({ ...records, rv: version });
            // The roles it writes join this transaction (`Access.open`): all of the change, or none.
            if (inside !== undefined) yield* inside;
          })
        ).pipe(
          Effect.catchTag("DurableObjectStorageError", (error) => Effect.die(error)),
          // A rolled back change leaves the shard's cache as it was before it wrote: drop it.
          Effect.tapCause(() => permissions.shard.invalidate),
          Effect.andThen(changed),
        );

      /** The slot `name` with its spec's input, which `managed:` stores without: for `ensure`, `set`, `get` and `Self`. */
      const fullSlot = Effect.fn(function* (name: string) {
        const stored = yield* storage.get<Managed.Stored>(`managed:${name}`);
        if (!Managed.live(stored)) return stored;
        const input = yield* storage.get<typeof Wire.Input.Type>(`input:${name}`);
        return input === undefined ? stored : { ...stored, spec: { ...stored.spec, input } };
      });

      /** The hosts with a socket open now, as the runtime has them: they outlast a restart of the object. */
      const openHosts = Effect.map(state.getWebSockets(), (sockets) =>
        new Set(Array.flatMap(sockets, (socket) => {
          const host = hostOf(socket.deserializeAttachment<string>());
          return host === undefined ? [] : [host];
        })));

      const relaysOf = Effect.map(storage.get<ReadonlyArray<RelayInfo>>("relays"), (relays) => relays ?? []);

      /** The ids whose control channel is open. */
      const connectedIds = Effect.map(state.getWebSockets(), (sockets) =>
        new Set(Array.flatMap(sockets, (socket) => {
          const id = socket.deserializeAttachment<string>();
          return id === null || !isKeyId(id) ? [] : [id];
        })));

      /** Every member, reported or not, with its membership and how relays and `mk instances` see it. */
      const seen = Effect.gen(function* () {
        const reports = yield* storage.list<Instances.Stored>({ prefix: "instance:" });
        const relays = yield* relaysOf;
        const connected = yield* connectedIds;
        const now = yield* Clock.currentTimeMillis;
        const members = yield* storage.list<Membership.Membership>({ prefix: "membership:" });
        return Array.map([...members], ([key, membership]): Seen => {
          const id = String.slice(key, "membership:".length);
          const report = reports.get(`instance:${id}`) ?? unreported(id);
          return { id, membership, stored: report, instance: Instances.view(report, connected.has(id), now, relays, membership.labels, membership.instance?.name) };
        });
      });

      /** One member, as `seen` has it; `undefined` for a key that is no member. */
      const seenOne = Effect.fn(function* (id: string) {
        const membership = yield* storage.get<Membership.Membership>(`membership:${id}`);
        if (membership === undefined) return undefined;
        const report = (yield* storage.get<Instances.Stored>(`instance:${id}`)) ?? unreported(id);
        const relays = yield* relaysOf;
        const sockets = yield* state.getWebSockets(id);
        const connected = Array.some(sockets, (socket) => socket.deserializeAttachment<string>() === id);
        const now = yield* Clock.currentTimeMillis;
        return { id, membership, stored: report, instance: Instances.view(report, connected, now, relays, membership.labels, membership.instance?.name) } satisfies Seen;
      });

      /** Which revision runs where, and those revisions. */
      const assigned = Effect.gen(function* () {
        const assignments = [...(yield* storage.list<Assignment>({ prefix: "assignment:" })).values()];
        const revisions = new Map<string, Revision>();
        for (const { revision } of assignments) {
          const stored = revisions.has(revision) ? undefined : yield* storage.get<Revision>(`revision:${revision}`);
          if (stored !== undefined) revisions.set(revision, stored);
        }
        return { assignments, revisions };
      });

      /** The bundles an instance that looks like `instance` and runs `platform` should run, by the assignments. */
      const bundlesFor = (current: Effect.Success<typeof assigned>, instance: Instance, platform: string) =>
        Revisions.desired(current.assignments, current.revisions, instance.labels, platform);

      /** The network's name: the object's (`getByName`), else what the first change of its roles stored. */
      const named = Effect.gen(function* () {
        const own = state.id.name ?? (yield* storage.get<string>("name"));
        // No name yet: no role was ever written, so no tuple names a role of it.
        return own ?? "";
      });

      /** What the engine holds of the network's object: its role tuples, which its object's cache serves while warm. */
      const tuples = (network: string) => Access.read(permissions, Access.networkScope(network)).pipe(Effect.orDie);

      /**
       * The hosts the network uses (`network#uses@host:<id>`, its half of a host's grant): where its instances may run,
       * next to what each host grants it. A network nobody addressed by name yet (`storage.name`) uses none.
       */
      const usedHosts = Effect.gen(function* () {
        const name = state.id.name ?? (yield* storage.get<string>("name"));
        if (name === undefined) return new Set<string>();
        const held = yield* tuples(name);
        return new Set(Array.flatMap(held, (tuple) => (tuple.relation === "uses" && String.startsWith(tuple.subject, "host:") ? [String.slice(tuple.subject, "host:".length)] : [])));
      });

      /** Whether the network gives `subject` (`oidc:<id>`, `servers:<network>`) the role `join` now. */
      const holdsJoin = Effect.fn(function* (subject: string) {
        const name = yield* named;
        const held = yield* tuples(name);
        return Array.some(Access.grantsOf(Access.networkScope(name), held), (grant) => grant.role === "join" && grant.subject === subject);
      });

      /** Whether anything of the network is stored or marked (`Membership.taken`), or a role is given on it. */
      const taken = (network: string) =>
        Effect.gen(function* () {
          for (const prefix of Membership.taken) {
            if ((yield* storage.list({ prefix, limit: 1 })).size > 0) return true;
          }
          return (yield* tuples(network)).length > 0;
        });

      /** The members that a `join` for one of `subjects` let in (`Membership.rule`), with their admissions. */
      const admittedBy = Effect.fn(function* (subjects: ReadonlyArray<string>) {
        if (subjects.length === 0) return [];
        const members = yield* storage.list<Membership.Membership>({ prefix: "membership:" });
        return Array.flatMap([...members], ([key, member]) =>
          member.rule !== undefined && subjects.includes(member.rule) ? [{ id: String.slice(key, "membership:".length), epoch: member.epoch }] : []);
      });

      /** Lets go the keys whose `join` is taken back: out of the network, their channels closed. The Worker has the directory follow. */
      const letGo = (evicted: ReadonlyArray<Unbound>) =>
        Effect.forEach(evicted, ({ id, epoch }) => remove(id, epoch, "The role that let it in was taken back"), { concurrency: 1, discard: true });

      const hostRecords = Effect.map(storage.list<Managed.HostRecord>({ prefix: "host:" }), (records) =>
        Array.map([...records], ([key, record]) => [String.slice(key, "host:".length), record] as const));

      const slots = Effect.map(storage.list<Managed.Stored>({ prefix: "managed:" }), (stored) => [...stored.values()]);
      const liveSlots = Effect.map(slots, Array.filter(Managed.live));

      const volumes = Effect.map(storage.list<Managed.VolumeRecord>({ prefix: "volume:" }), (records) =>
        Array.map([...records], ([key, record]) => [String.slice(key, "volume:".length), record] as const));

      /**
       * What a change of the instance `name` that may start it or add volumes is checked against, at `time`, which
       * the change read before anything else (`at`), so its commit finds whether the network moved past its reads.
       */
      const conditions = Effect.fn(function* (name: string, time: Managed.At) {
        const hosts = yield* hostRecords;
        const stored = yield* slots;
        const kept = yield* volumes;
        const uses = yield* usedHosts;
        const { hosting, why } = Managed.hostingFor(hosts, uses, time.now);
        const usage = Managed.usage(stored, kept, name);
        return { ...time, hosting, why, usage } satisfies Managed.Conditions;
      });

      const volumeRecords = (created: Managed.NewVolumes) => Record.fromEntries(Array.map(created, ([name, volume]) => [`volume:${name}`, volume] as const));

      /**
       * The phase of a slot, as its member, the bundles it should run and its host's socket say, and when it changes
       * by time alone (`Managed.changesAt`).
       */
      const phaseWith = (current: Effect.Success<typeof assigned>, hosts: ReadonlyMap<string, Managed.HostRecord>, open: ReadonlySet<string>, now: number) => {
        const seenOf = (slot: Managed.Slot, member: Seen | undefined): Managed.Seen => ({
          member: member?.instance,
          bundles: member?.stored.bundles,
          desired: member === undefined ? [] : Array.map(bundlesFor(current, member.instance, member.stored.platform), (bundle) => bundle.digest),
          host: slot.host === undefined ? undefined : Managed.hostSeen(hosts.get(slot.host), open.has(slot.host), now),
        });
        return {
          phase: (slot: Managed.Slot, member: Seen | undefined): Managed.Phased => {
            const phased = Managed.phase(slot, seenOf(slot, member), now);
            const held = Managed.limitCondition(slot);
            const conditions = [...Wire.conditionsOf(slot.wake, slot.host === undefined ? undefined : hosts.get(slot.host)?.grant), ...(held === undefined ? [] : [held])];
            return conditions.length === 0 ? phased : { ...phased, conditions };
          },
          changesAt: (slot: Managed.Slot, member: Seen | undefined) => earliest([Managed.changesAt(slot, seenOf(slot, member), now), offlineAt(member)]),
        };
      };

      /** `phaseWith` the assignments, the hosts and the time as they are now. */
      const phasing = Effect.gen(function* () {
        const current = yield* assigned;
        const hosts = yield* hostRecords;
        const open = yield* openHosts;
        const now = yield* Clock.currentTimeMillis;
        return phaseWith(current, new Map(hosts), open, now);
      });

      /** What phases are derived with: the members by id, the assignments, the hosts, and the time. */
      const phases = Effect.gen(function* () {
        const members = yield* seen;
        const byId = new Map(Array.map(members, (member) => [member.id, member] as const));
        const phaseOf = yield* phasing;
        const memberOf = (slot: Managed.Slot) => (slot.member === undefined ? undefined : byId.get(slot.member.id));
        return {
          members,
          memberOf,
          phase: (slot: Managed.Slot) => phaseOf.phase(slot, memberOf(slot)),
          changesAt: (slot: Managed.Slot) => phaseOf.changesAt(slot, memberOf(slot)),
        };
      });

      /** A managed instance as the API shows it, with what its member runs. */
      const managedRecord = (slot: Managed.Slot, phased: Managed.Phased, member: Seen | undefined): Wire.Managed => ({
        ...Managed.view(slot, phased, member?.instance),
        ...(member?.stored.bundles === undefined ? {} : { bundles: member.stored.bundles }),
      });

      const joinedRecord = (member: Seen): Wire.Joined => ({
        _tag: "Joined",
        member: member.instance,
        ...(member.stored.bundles === undefined ? {} : { bundles: member.stored.bundles }),
      });

      /**
       * Shows `managed` slots and `joined` members as the API shows them now, each stamped with the network's next
       * `resourceVersion` where that differs from how it was last shown (`Managed.shown`, `shown:<id>`), in one change:
       * so a long-poll hears every change of what `get` and `list` show. Answers the records, a joined member's with
       * when it last changed, and the version of the change, if there was one.
       */
      const stamped = Effect.fn(function* (
        managed: ReadonlyArray<{ readonly slot: Managed.Slot; readonly phased: Managed.Phased; readonly member: Seen | undefined }>,
        joined: ReadonlyArray<Seen>,
      ) {
        const shownBefore = joined.length === 0 ? new Map<string, Shown>() : yield* storage.list<Shown>({ prefix: "shown:" });
        const slots = Array.map(managed, (entry) => {
          const record = managedRecord(entry.slot, entry.phased, entry.member);
          return { ...entry, record, view: fingerprint(record) };
        });
        const members = Array.map(joined, (member) => {
          const record = joinedRecord(member);
          return { id: member.id, record, view: fingerprint(record), before: shownBefore.get(`shown:${member.id}`) };
        });
        const stale = Array.some(slots, ({ slot, phased, view }) => Managed.unshown(slot, phased, view)) || Array.some(members, ({ view, before }) => before?.view !== view);
        if (!stale) {
          return {
            managed: Array.map(slots, ({ record }) => record),
            joined: Array.map(members, ({ record, before }) => ({ record, resourceVersion: before?.resourceVersion ?? 0 })),
            version: undefined,
          };
        }
        // In one transaction, at the network's next version as the transaction reads it: a slot is stamped only as it
        // is stored now and only if nothing changed it since it was read; one that changed meanwhile is left to the
        // next read, which shows it as it is then. A stamp writes only how it was shown, never what was read.
        const now = yield* Clock.currentTimeMillis;
        const done = yield* storage.transaction((txn) =>
          Effect.gen(function* () {
            const version = ((yield* txn.get<number>("rv")) ?? 0) + 1;
            const writes: Record<string, unknown> = {};
            const versions = new Map<string, number>();
            for (const { slot, phased, view } of slots) {
              if (!Managed.unshown(slot, phased, view)) continue;
              const current = yield* txn.get<Managed.Stored>(`managed:${slot.name}`);
              const next = Managed.shownSince(current, slot, phased, view, { now, version });
              if (next === undefined) continue;
              writes[`managed:${slot.name}`] = next;
              versions.set(`managed:${slot.name}`, version);
            }
            for (const { id, view, before } of members) {
              if (before?.view === view) continue;
              // A member let go meanwhile is shown no more.
              if ((yield* txn.get(`membership:${id}`)) === undefined) continue;
              writes[`shown:${id}`] = { view, resourceVersion: version } satisfies Shown;
              versions.set(`shown:${id}`, version);
            }
            if (versions.size > 0) yield* txn.put({ ...writes, rv: version });
            return { version: versions.size > 0 ? version : undefined, versions };
          })
        ).pipe(Effect.orDie);
        if (done.version !== undefined) yield* changed;
        return {
          managed: Array.map(slots, ({ slot, record }) => {
            const version = done.versions.get(`managed:${slot.name}`);
            return version === undefined ? record : { ...record, resourceVersion: version };
          }),
          joined: Array.map(members, ({ id, record, before }) => ({ record, resourceVersion: done.versions.get(`shown:${id}`) ?? before?.resourceVersion ?? 0 })),
          version: done.version,
        };
      });

      /**
       * `slot`, which a change stamps with its own `resourceVersion`, as the API shows it after the change (`shown`), so
       * showing it next stamps nothing more: the version the change answers is the one its host hears.
       */
      const presented = Effect.fn(function* (slot: Managed.Slot) {
        const derived = yield* phases;
        return { ...slot, shown: fingerprint(managedRecord(slot, derived.phase(slot), derived.memberOf(slot))) } satisfies Managed.Slot;
      });

      /** The managed instance as the API shows it now (stamped), when that last changed, and when it may by time alone. */
      const shownRecord = Effect.fn(function* (slot: Managed.Slot) {
        const derived = yield* phases;
        const { managed: [shown] } = yield* stamped([{ slot, phased: derived.phase(slot), member: derived.memberOf(slot) }], []);
        const record = shown ?? managedRecord(slot, derived.phase(slot), derived.memberOf(slot));
        return { record, resourceVersion: record.resourceVersion, changesAt: derived.changesAt(slot) };
      });

      /** The managed instance as the API shows it now. */
      const recordFor = (slot: Managed.Slot) => Effect.map(shownRecord(slot), ({ record }) => record);

      /**
       * The instance `ref` names: a managed one by its name, a member by its key id, as the API shows it, and when a
       * managed one may change by time alone.
       */
      const recordOf = Effect.fn(function* (ref: string) {
        if (!isKeyId(ref)) {
          const stored = yield* fullSlot(ref);
          return Managed.live(stored) ? yield* shownRecord(stored) : undefined;
        }
        const member = yield* seenOne(ref);
        if (member === undefined) return undefined;
        const name = member.membership.instance?.name;
        const slot = name === undefined ? undefined : yield* storage.get<Managed.Stored>(`managed:${name}`);
        if (Managed.live(slot) && slot.member?.id === ref) return yield* shownRecord(slot);
        const { joined: [shown] } = yield* stamped([], [member]);
        return { record: shown?.record ?? joinedRecord(member), resourceVersion: shown?.resourceVersion ?? 0, changesAt: offlineAt(member) };
      });

      /** What left the list at the change `version` (`removedKey`), and the removals too old to keep, to delete. */
      const removal = Effect.fn(function* (version: number, labels: LabelSelector.Labels) {
        const forgotten = yield* storage.list({ prefix: "removed:", end: removedKey(version - removalLog), limit: 50 });
        return { records: { [removedKey(version)]: { labels } satisfies Removal }, removed: [...forgotten.keys()] };
      });

      /** What `ref` names: a managed instance, the key bound to one, a joined member, or nothing. */
      const resolve = Effect.fn(function* (ref: string) {
        if (!isKeyId(ref)) {
          const stored = yield* fullSlot(ref);
          return Managed.live(stored) ? { _tag: "Managed" as const, slot: stored } : { _tag: "None" as const };
        }
        const membership = yield* storage.get<Membership.Membership>(`membership:${ref}`);
        if (membership === undefined) return { _tag: "None" as const };
        const name = membership.instance?.name;
        const slot = name === undefined ? undefined : yield* storage.get<Managed.Stored>(`managed:${name}`);
        if (Managed.live(slot) && slot.member?.id === ref) return { _tag: "Bound" as const, name: slot.name };
        return { _tag: "Joined" as const, membership };
      });

      /** Tells the host of `slot`, once it said what it serves, how the instance is to be now. */
      const tellHost = Effect.fn(function* (slot: Managed.Slot) {
        if (slot.host === undefined) return;
        for (const socket of yield* state.getWebSockets(hostTag(slot.host))) {
          if (socket.deserializeAttachment<string>() !== hostTag(slot.host)) continue;
          yield* tellHostSocket(socket, { _tag: "Changed", resourceVersion: slot.resourceVersion, instance: Managed.assigned(slot) });
        }
      });

      /**
       * Brings the effective state of the network's instances to what their hosts' grants allow now (`Managed.limits`):
       * an instance whose grant has no room for it, is gone, ended, or is of a host the network does not use, stops (its
       * `desired` is `Stopped`, its `limited` says why), and runs again by itself once the grant allows it. As one change of
       * the network (`commit`), and then each host hears what changed. The next time a grant ends by time alone is set as
       * the object's alarm. Called after every change that may move the plan: a grant, the hosts the network uses, an
       * instance created, changed or deleted, and when an alarm says a grant ended. Answers how many instances it changed.
       */
      const reconcile = Effect.gen(function* () {
        const changed = yield* atomically(Effect.gen(function* () {
          const time = yield* at;
          const all = yield* slots;
          const records = yield* hostRecords;
          const uses = yield* usedHosts;
          const next = Managed.limited(all, Managed.limits(all, { hosts: new Map(records), uses, now: time.now }), time);
          if (next.length === 0) return next;
          // The slots as stored lack their input, which stays where it is (`slotRecord`).
          yield* commit(time.version, Array.reduce(next, {}, (written, slot) => ({ ...written, ...slotRecord(slot) })));
          return next;
        }));
        for (const slot of changed) yield* tellHost(slot);
        const now = yield* Clock.currentTimeMillis;
        const records = yield* hostRecords;
        const uses = yield* usedHosts;
        const next = Managed.limitsAt({ hosts: new Map(records), uses, now });
        if (next !== undefined) {
          const alarm = yield* storage.getAlarm();
          if (alarm === null || alarm > next) yield* storage.setAlarm(next);
        }
        return changed.length;
      });

      /** What a managed instance's member hears after `Welcome`: which instance it is, if it still is one. */
      const selfOf = Effect.fn(function* (id: string, membership: Membership.Membership) {
        const name = membership.instance?.name;
        const slot = name === undefined ? undefined : yield* fullSlot(name);
        if (!Managed.live(slot) || slot.member?.id !== id) return undefined;
        const { input } = slot.spec;
        return {
          _tag: "Self",
          name: slot.name,
          generation: slot.generation,
          ...(input === undefined ? {} : { input }),
        } satisfies FromRegistry;
      });

      /**
       * Welcomes the member `id` on `socket` with its labels, and a managed instance's member with `Self` right after,
       * before any `Bundles`: the connector decides it is no managed instance when `Bundles` come first. `Self` is read
       * first, so the two go out back to back, with no read in between.
       */
      const welcome = Effect.fn(function* (socket: Cloudflare.WebSocket, id: string, network: string, membership: Membership.Membership) {
        const self = yield* selfOf(id, membership);
        yield* send(socket, { _tag: "Welcome", network, labels: membership.labels });
        if (self !== undefined) yield* send(socket, self);
      });

      /**
       * Lets the key `id` go by its admission `epoch`: no member, out of the key set, its channel closed with
       * `reason`, that admission never admits it again, and the managed instance it was bound to, if any, free for a
       * new key (`Managed.left`), in one transaction. A member that joined by itself leaves the list: the long-polls
       * of the list hear it (`removed:<rv>`).
       */
      const remove = Effect.fn(function* (id: string, epoch: number, reason: string) {
        const unbound = yield* atomically(Effect.gen(function* () {
          const time = yield* at;
          const current = yield* seat(id);
          const next = Membership.leave(current, epoch);
          const name = current.member?.instance?.name;
          const slot = name === undefined ? undefined : yield* storage.get<Managed.Stored>(`managed:${name}`);
          const unbound = Managed.live(slot) ? Managed.left(slot, id, epoch, time) : undefined;
          const listed = Managed.live(slot) && slot.member?.id === id ? undefined : yield* seenOne(id);
          const leaving = listed === undefined ? undefined : yield* removal(time.version, listed.instance.labels);
          yield* commit(
            time.version,
            { [`left:${id}`]: Membership.gone(next), ...(unbound === undefined ? {} : slotRecord(unbound)), ...leaving?.records },
            [`membership:${id}`, `instance:${id}`, `shown:${id}`, ...(leaving?.removed ?? [])],
          );
          return unbound;
        }));
        if (unbound !== undefined) yield* tellHost(unbound);
        yield* closeKey(id, reason);
      });

      /**
       * The keys the network retired from its managed instances that it may forget now (`Managed.forgettable`): gone
       * with their generation, and not let in again, nor waiting after a `Pending` answer (`Managed.due`); at most
       * `Managed.forgetAtOnce`, each a call of the directory for the Worker. Of every instance, so one the directory
       * answered `Pending` for is asked again with any later observation. Read alone: `forgotten` checks again.
       */
      const forgettable = Effect.gen(function* () {
        const forget: Array<Retiree> = [];
        const now = yield* Clock.currentTimeMillis;
        for (const [key, retired] of yield* storage.list<Managed.Retired>({ prefix: "retired:" })) {
          if (forget.length >= Managed.forgetAtOnce) break;
          if (!Managed.due(retired, now)) continue;
          // `retired:<name>:<id>`: the name is what lies between.
          const name = String.slice(key, "retired:".length, key.length - retired.id.length - 1);
          const stored = yield* storage.get<Managed.Stored>(`managed:${name}`);
          if (!Managed.forgettable(stored, retired)) continue;
          if ((yield* storage.get(`membership:${retired.id}`)) !== undefined) continue;
          forget.push({ name, id: retired.id, epoch: retired.epoch });
        }
        return forget;
      });

      /** Closes the channel of the key `id`, which the network let go, with `reason`. */
      const closeKey = Effect.fn(function* (id: string, reason: string) {
        for (const socket of yield* state.getWebSockets(id)) {
          // One let go already, by a removal at the same time, is closing.
          if (socket.deserializeAttachment<string>() === null) continue;
          socket.serializeAttachment(null);
          yield* socket.close(4001, reason);
        }
      });

      /**
       * What lets go the key that a change of its managed instance unbound (`retired`), for the commit of that change,
       * so the instance and its key never part in two steps that a crash could split: out of the network by its
       * admission, as `remove` does, and its channel closed once the change is in (`closeKey`). A later admission of
       * the key stays. As its instance's member it was in no list of members that joined by themselves.
       */
      const retiring = Effect.fn(function* (retired: Managed.Retired | undefined) {
        const none: { readonly records: { readonly [key: string]: unknown }; readonly removed: ReadonlyArray<string> } = { records: {}, removed: [] };
        if (retired === undefined) return none;
        const current = yield* seat(retired.id);
        const next = Membership.leave(current, retired.epoch);
        if (next.member !== undefined) return none;
        return { records: { [`left:${retired.id}`]: Membership.gone(next) }, removed: [`membership:${retired.id}`, `instance:${retired.id}`, `shown:${retired.id}`] };
      });

      /** The key's seat: its membership, if any, and what the network kept of it once it let it go. */
      const seat = Effect.fn(function* (id: string) {
        const member = yield* storage.get<Membership.Membership>(`membership:${id}`);
        const gone = yield* storage.get<Membership.Gone>(`left:${id}`);
        return Membership.seat({ member, gone });
      });

      /** Tells the instance on `socket` which bundles it runs, by the labels it said hello with. */
      const offer = Effect.fn(function* (socket: Cloudflare.WebSocket, current: Effect.Success<typeof assigned>) {
        const id = socket.deserializeAttachment<string>();
        if (id === null || !isKeyId(id)) return;
        const stored = yield* storage.get<Instances.Stored>(`instance:${id}`);
        const membership = yield* storage.get<Membership.Membership>(`membership:${id}`);
        if (stored === undefined || membership === undefined) return;
        const relays = yield* relaysOf;
        const now = yield* Clock.currentTimeMillis;
        const instance = Instances.view(stored, true, now, relays, membership.labels, membership.instance?.name);
        yield* send(socket, { _tag: "Bundles", bundles: bundlesFor(current, instance, stored.platform) });
      });

      /**
       * The member `id` of a managed instance gets the instance's labels: its membership says them, and it hears them
       * (`Welcome`, then `Self`), and the bundles they give it.
       */
      const relabel = Effect.fn(function* (id: string, slot: Managed.Slot) {
        // As stored when it writes: a key let go meanwhile stays gone.
        const relabeled = yield* storage.transaction((txn) =>
          Effect.gen(function* () {
            const membership = yield* txn.get<Membership.Membership>(`membership:${id}`);
            if (membership === undefined) return undefined;
            const relabeled = { ...membership, labels: slot.labels } satisfies Membership.Membership;
            yield* txn.put(`membership:${id}`, relabeled);
            return relabeled;
          })
        ).pipe(Effect.orDie);
        if (relabeled === undefined) return;
        const network = yield* storage.get<string>("name");
        const current = yield* assigned;
        for (const socket of yield* state.getWebSockets(id)) {
          if (socket.deserializeAttachment<string>() !== id) continue;
          if (network !== undefined) yield* welcome(socket, id, network, relabeled);
          yield* offer(socket, current);
        }
      });

      /**
       * Assigns `revision` to `selector`, in place of the selector's previous one, which the assignment remembers, and
       * tells every connected instance what it runs now. A revision stored before keeps how it was described.
       */
      const publish = Effect.fn(function* (revision: Revision, selector: string, by: string) {
        const now = yield* Clock.currentTimeMillis;
        // Read and written in one transaction: the assignment remembers the one it replaces, as stored.
        const kept = yield* storage.transaction((txn) =>
          Effect.gen(function* () {
            const kept = (yield* txn.get<Revision>(`revision:${revision.id}`)) ?? revision;
            const before = yield* txn.get<Assignment>(`assignment:${selector}`);
            yield* txn.put({
              [`revision:${revision.id}`]: kept,
              [`assignment:${selector}`]: Revisions.assign(before, { selector, revision: revision.id, at: now, by }),
            });
            return kept;
          })
        ).pipe(Effect.orDie);
        // What each member should run changed, and with it, maybe, the phases.
        yield* changed;
        const current = yield* assigned;
        for (const socket of yield* state.getWebSockets()) yield* offer(socket, current);
        return kept;
      });

      /**
       * Changes the record of `host` as it is stored when it writes, if the network grants it; whether it does. A
       * record read before and written after, as a grant meanwhile, would be lost.
       */
      const updateHost = (host: string, change: (record: Managed.HostRecord) => Managed.HostRecord) =>
        storage.transaction((txn) =>
          Effect.gen(function* () {
            const record = yield* txn.get<Managed.HostRecord>(`host:${host}`);
            if (record === undefined) return false;
            yield* txn.put(`host:${host}`, change(record));
            return true;
          })
        ).pipe(Effect.orDie);

      /**
       * Changes what the network grants `host`, or what the host serves, as a change of the network (`commit`): an
       * `ensure`, `set` or wake that read the host before commits `Stale` and reads it again. `change` answers the
       * record to store, or `undefined` to store nothing; whether it stored one.
       */
      const changeHost = (host: string, change: (record: Managed.HostRecord | undefined) => Managed.HostRecord | undefined) =>
        atomically(Effect.gen(function* () {
          const time = yield* at;
          const record = yield* storage.get<Managed.HostRecord>(`host:${host}`);
          const next = change(record);
          if (next === undefined) return false;
          yield* commit(time.version, { [`host:${host}`]: next });
          return true;
        }));

      /**
       * Takes the grant of `host` away: `Applied` with whether there was one. Its instances stay assigned to it and stop
       * gracefully, their volumes kept: `reconcile`, which `setGrant` runs next, sets each `NoGrant` and tells the host
       * over its socket, which stays open while it runs any (`fetch`). Nothing new starts until a host is granted again;
       * the tokens it was given for them go in the same write, so none lets a key in any more. As change `seq` of the
       * host's index, fenced as `setGrant` says.
       */
      const takeGrant = (host: string, seq: number) =>
        Effect.gen(function* () {
          // A change of the network, as a grant is: what read the grant before reads again.
          const taken = yield* atomically(Effect.gen(function* () {
            const time = yield* at;
            const last = yield* storage.get<HostIndex.Fence>(`hostSeq:${host}`);
            const fenced = HostIndex.fence(last, seq, undefined);
            if (fenced._tag !== "Apply") return fenced;
            const fenceRecord = (had: boolean) => ({ [`hostSeq:${host}`]: HostIndex.fenceOf(seq, undefined, had) });
            if ((yield* storage.get<Managed.HostRecord>(`host:${host}`)) === undefined) {
              yield* commit(time.version, fenceRecord(false));
              return { _tag: "Applied" as const, had: false };
            }
            const live = yield* liveSlots;
            const holding = Array.filter(live, (slot) => slot.host === host && Managed.tokenOf(slot) !== undefined);
            const none: { readonly [key: string]: unknown } = {};
            const records = Array.reduce(holding, none, (written, slot) => ({ ...written, ...slotRecord(Managed.voided(slot)) }));
            const index = Array.flatMap(holding, (slot) => tokenIndex(slot.name, slot, Managed.voided(slot)).removed);
            yield* commit(time.version, { ...records, ...fenceRecord(true) }, [`host:${host}`, ...index]);
            return { _tag: "Applied" as const, had: true };
          }));
          // A host that runs nothing here any more has nothing to hear: its socket closes.
          const live = yield* liveSlots;
          const stillRuns = Array.some(live, (slot) => slot.host === host);
          if (taken._tag === "Applied" && taken.had && !stillRuns) {
            for (const socket of yield* state.getWebSockets(hostTag(host))) {
              socket.serializeAttachment(null);
              yield* socket.close(revoked, "The network no longer grants this host");
            }
          }
          return taken;
        });

      /** The revision whose id is or starts with `ref`: the keys are sorted, so two of them say whether it is the only one. */
      const find = (ref: string) => Effect.map(storage.list<Revision>({ prefix: `revision:${ref}`, limit: 2 }), (matching) => Revisions.lookup([...matching.values()]));

      /**
       * Stores that the managed instance `name` is `Ready`, the first time since its start that it is, even when nobody
       * asks for it, so it never fails for not joining after.
       */
      const readyCheck = Effect.fn(function* (name: string) {
        const slot = yield* storage.get<Managed.Stored>(`managed:${name}`);
        if (!Managed.live(slot) || slot.member === undefined || slot.readyAt !== undefined) return;
        const member = yield* seenOne(slot.member.id);
        const phaseOf = yield* phasing;
        const phased = phaseOf.phase(slot, member);
        if (phased.phase === "Ready") yield* stamped([{ slot, phased, member }], []);
      });

      const received = Effect.fn(function* (socket: Cloudflare.WebSocket, text: string) {
        const id = socket.deserializeAttachment<string>();
        if (id === null) return;
        const message = yield* decodeMessage(text);
        const membership = yield* atomically(storeReport(id, message));
        if (membership === undefined) return;
        // Hello says the labels and platform its bundles depend on.
        if (message._tag === "Hello") {
          const current = yield* assigned;
          yield* offer(socket, current);
        }
        if (membership.instance !== undefined) {
          yield* readyCheck(membership.instance.name);
          yield* sleepIfEmpty(membership.instance.name, message.load);
        }
      });

      /**
       * Stores what the member `id` said, as it is stored when it writes; its membership, or `undefined` for a key let
       * go while its channel was open, which says nothing more here. Wakes the long-polls when it shows otherwise.
       */
      const storeReport = Effect.fn(function* (id: string, message: FromConnector) {
        const time = yield* at;
        const membership = yield* storage.get<Membership.Membership>(`membership:${id}`);
        if (membership === undefined) return undefined;
        const key = `instance:${id}`;
        const earlier = yield* storage.get<Instances.Stored>(key);
        const now = time.now;
        const seen = { load: message.load, addrs: message.addrs, seenAt: now, ...(message.relay === undefined ? {} : { relay: message.relay }) };
        const stored = message._tag === "Hello"
          ? ({ id, labels: message.labels, platform: message.platform, version: message.version, ...seen } satisfies Instances.Stored)
          : earlier === undefined
          ? undefined
          : (() => {
            const { relay: _, bundles: before, ...kept } = earlier;
            // A report that names no bundles keeps what the one before said.
            const bundles = message.bundles ?? before;
            return { ...kept, ...seen, ...(bundles === undefined ? {} : { bundles }) } satisfies Instances.Stored;
          })();
        if (stored !== undefined) {
          // A member that joined by itself and now shows other labels may leave what a list long-poll selects.
          const relays = yield* relaysOf;
          const labelsOf = (report: Instances.Stored) => Instances.view(report, true, now, relays, membership.labels).labels;
          const before = labelsOf(earlier ?? unreported(id));
          if (membership.instance === undefined && !Managed.sameLabels(before, labelsOf(stored))) {
            const leaving = yield* removal(time.version, before);
            yield* commit(time.version, { [key]: stored, ...leaving.records }, leaving.removed);
          } else {
            // Not past the network's version, as a report comes often: but only while it is still a member, and over
            // the report it read, so nothing in between is lost.
            const wrote = yield* storage.transaction((txn) =>
              Effect.gen(function* () {
                if ((yield* txn.get(`membership:${id}`)) === undefined) return false;
                const now = yield* txn.get<Instances.Stored>(key);
                if (!Equal.equals(now, earlier)) return yield* Stale.make({});
                yield* txn.put(key, stored);
                return true;
              })
            ).pipe(Effect.catchTag("DurableObjectStorageError", (error) => Effect.die(error)));
            if (!wrote) return undefined;
            // Only what the API shows wakes the long-polls, not the time of the last message.
            if (message._tag === "Hello" || earlier === undefined || !Equal.equals({ ...earlier, seenAt: 0 }, { ...stored, seenAt: 0 })) yield* changed;
          }
        }
        return membership;
      });

      /**
       * A host's socket said what the host serves: kept for `ensure`, and the host gets every instance it runs. A host
       * the network no longer grants hears them too while it runs any, each stopped, so it stops them gracefully.
       */
      const hostSaid = Effect.fn(function* (socket: Cloudflare.WebSocket, host: string, text: string) {
        const capabilities = yield* decodeCapabilities(text);
        const granted = yield* changeHost(host, (record) => (record === undefined ? undefined : { ...record, capabilities }));
        const live = yield* liveSlots;
        const assignedHere = Array.filter(live, (slot) => slot.host === host);
        if (!granted && assignedHere.length === 0) return yield* socket.close(revoked, "The network no longer grants this host");
        socket.serializeAttachment(hostTag(host));
        const network = (yield* storage.get<string>("name")) ?? "";
        const resourceVersion = (yield* storage.get<number>("rv")) ?? 0;
        yield* tellHostSocket(socket, { _tag: "Snapshot", network, resourceVersion, instances: Array.map(assignedHere, Managed.assigned) });
      });

      /** The managed instance `slot` as waking (`set` to `Running`) would leave it, within the grant, or why not. */
      const waking = Effect.fn(function* (slot: Managed.Slot, at: Managed.At) {
        const member = slot.member === undefined ? undefined : yield* seenOne(slot.member.id);
        const time = yield* conditions(slot.name, at);
        return { time, woken: Managed.set(slot, { desired: "Running" }, member?.instance, time) };
      });

      /**
       * Whether the managed instance `slot` would wake for a login: within the grant, with a host. If not for either,
       * which refusal it would get (`OverQuota`, `NoHost`).
       */
      const wakeable = (slot: Managed.Slot) => Effect.flatMap(at, (time) => Effect.map(waking(slot, time), ({ woken }) =>
        woken._tag === "Set" ? woken.changed : woken._tag === "OverQuota" || woken._tag === "NoHost" ? woken._tag : false));

      /**
       * The managed instance `name` wakes (`set` to `Running`) for a login, as it is stored when it wakes; whether it
       * does, within the grant.
       */
      const wakeUp = Effect.fn(function* (name: string) {
        const woken = yield* atomically(Effect.gen(function* () {
          const read = yield* at;
          const slot = yield* storage.get<Managed.Stored>(`managed:${name}`);
          if (!Managed.live(slot)) return undefined;
          const { time, woken } = yield* waking(slot, read);
          if (woken._tag !== "Set" || !woken.changed) return undefined;
          const shown = yield* presented(woken.slot);
          yield* commit(time.version, { ...slotRecord(shown), ...volumeRecords(woken.volumes) });
          return shown;
        }));
        if (woken === undefined) return false;
        yield* tellHost(woken);
        return true;
      });

      /**
       * The network's instances `selector` picks, both kinds: the managed ones by their labels (`Managed.labelsOf`) and
       * name, and the members that are no managed instance's. A managed instance comes without its spec's input, which
       * `get` has. And whether any of them changed past `after`: a managed one stamped later, a member admitted or
       * relabeled later.
       */
      const listing = Effect.fn(function* (selector: LabelSelector.LabelSelector, after: number | undefined) {
        const derived = yield* phases;
        const live = yield* liveSlots;
        const picks = LabelSelector.matches(selector);
        const bound = new Set(Array.flatMap(live, (slot) => (slot.member === undefined ? [] : [slot.member.id])));
        const managed = Array.filter(live, (slot) => picks(Managed.labelsOf(slot)));
        const joined = Array.filter(derived.members, (member) => !bound.has(member.id) && picks(member.instance.labels));
        const shown = yield* stamped(Array.map(managed, (slot) => ({ slot, phased: derived.phase(slot), member: derived.memberOf(slot) })), joined);
        const later = (version: number) => after !== undefined && version > after;
        const instances: ReadonlyArray<Wire.InstanceRecord> = [...shown.managed, ...Array.map(shown.joined, ({ record }) => record)];
        const changedAfter = Array.some(shown.managed, (record) => later(record.resourceVersion)) || Array.some(shown.joined, ({ resourceVersion }) => later(resourceVersion));
        // When one of them changes by time alone: a phase, or a member that goes silent.
        const changesAt = earliest([...Array.map(managed, derived.changesAt), ...Array.map(joined, offlineAt)]);
        return { instances, changedAfter, changesAt, version: shown.version };
      });

      /** Whether an instance `selector` picks left the list after the change `after`. */
      const leftAfter = Effect.fn(function* (selector: LabelSelector.LabelSelector, after: number) {
        const removals = yield* storage.list<Removal>({ prefix: "removed:", start: removedKey(after + 1) });
        return Array.some([...removals.values()], (removal) => LabelSelector.matches(selector)(removal.labels));
      });

      /** Changes the managed instance `ref` names (`Managed.set`), as the API's `set` does. */
      const setInstance = (ref: string, change: Wire.Change) =>
        atomically(Effect.gen(function* () {
          const read = yield* at;
          const target = yield* resolve(ref);
          switch (target._tag) {
            case "None":
              return { _tag: "NotFound" as const, reason: `No instance ${ref}` };
            case "Bound":
              return { _tag: "Conflict" as const, reason: `${ref} is the key of the managed instance ${target.name}: change it by its name` };
            case "Joined":
              return { _tag: "Conflict" as const, reason: `${ref} joined by itself: it has no desired state or spec to set` };
          }
          const slot = target.slot;
          const member = slot.member === undefined ? undefined : yield* seenOne(slot.member.id);
          const time = yield* conditions(slot.name, read);
          const updated = Managed.set(slot, change, member?.instance, time);
          if (updated._tag !== "Set") return updated.limit === undefined ? { _tag: updated._tag, reason: updated.reason } : { _tag: updated._tag, reason: updated.reason, limit: updated.limit };
          const result = updated.changed ? yield* presented(updated.slot) : updated.slot;
          if (updated.changed) {
            const stored = withInput(result);
            // New labels, or a spec of another platform or version, may move it out of what a list long-poll selects.
            const before = Managed.labelsOf(slot);
            const moved = Managed.sameLabels(before, Managed.labelsOf(updated.slot)) ? undefined : yield* removal(time.version, before);
            const retire = yield* retiring(updated.retired);
            const index = tokenIndex(slot.name, slot, updated.slot);
            yield* commit(
              time.version,
              { ...stored.records, ...volumeRecords(updated.volumes), ...moved?.records, ...retiredRecord(slot.name, updated.retired), ...retire.records, ...index.records },
              [...stored.removed, ...(moved?.removed ?? []), ...retire.removed, ...index.removed],
            );
            if (updated.retired !== undefined) yield* closeKey(updated.retired.id, "The instance was replaced by a new generation");
            if (updated.relabel !== undefined) yield* relabel(updated.relabel.id, result);
            yield* tellHost(result);
          }
          return { _tag: "Set" as const, record: yield* recordFor(result), ...unboundOf(updated.retired) };
        }));

      /** `setInstance`, then the plan (`reconcile`): the room an instance freed or took may move which others run. */
      const setAndReconcile = (ref: string, change: Wire.Change) => Effect.tap(setInstance(ref, change), (result) => (result._tag === "Set" ? reconcile : Effect.void));

      /**
       * The managed instance `name` sleeps once its server had no player for as long as its host's grant says
       * (`Grant.sleepAfterSeconds`, `Managed.sleepStep`), whatever its game does: stopped as it was then (`ifRevision`),
       * and never with players on it (`Occupied`). A player's join wakes it as its `wake` says; one no join wakes
       * (`manual`) never sleeps so. Since when it is empty is kept (`empty:<name>`), as the object hibernates between
       * reports; it is written only when that changes, and a login routed to it takes it away (`routeFor`).
       */
      const sleepIfEmpty = Effect.fn(function* (name: string, load: { readonly ready: boolean; readonly players: number }) {
        const key = `empty:${name}`;
        const stored = yield* storage.get<Managed.Stored>(`managed:${name}`);
        const slot = Managed.live(stored) ? stored : undefined;
        const hosting = slot?.host === undefined ? undefined : yield* storage.get<Managed.HostRecord>(`host:${slot.host}`);
        const since = yield* storage.get<number>(key);
        const now = yield* Clock.currentTimeMillis;
        const afterSeconds = hosting?.grant.sleepAfterSeconds;
        const step = Managed.sleepStep({ since, now, running: slot?.desired === "Running", wakes: slot !== undefined && hosting !== undefined && Wire.effectiveWake(slot.wake, hosting.grant) === "onRoute", ready: load.ready, players: load.players, afterSeconds });
        if (step === "Start") return yield* storage.put(key, now);
        if (step === "Clear") return yield* storage.delete(key);
        if (step === "Keep" || slot === undefined) return;
        yield* storage.delete(key);
        const slept = yield* setAndReconcile(name, { desired: "Stopped", ifRevision: slot.revision });
        if (slept._tag === "Set") yield* Effect.logInfo(`${name} sleeps: no player on it for ${afterSeconds} s, as its host's grant says`);
      });

      return {
        /**
         * Where players typing an address of `network` go: the instances its route for the hostname `label` picks
         * (`label` is the one DNS label before the network's name, none for its bare address), else the managed
         * instance of that name; for the bare address without a route, its entry (`minekube.com/entry=true`). A
         * managed instance's member is among them only once the instance is `Ready`. With `wake`, for a login that
         * found no instance to go to, the first stopped matching instance that wakes on route wakes, within the grant,
         * and the route says `starting` while one is on its way, until it is `Ready`. `undefined` for a network
         * without members or managed instances.
         */
        routeFor: (network: string, wake: boolean, label?: string) =>
          Effect.gen(function* () {
            const derived = yield* phases;
            const live = yield* liveSlots;
            if (derived.members.length === 0 && live.length === 0) return undefined;
            const phased = Array.map(live, (slot) => ({ slot, phase: derived.phase(slot).phase }));
            const managedBy = new Map(Array.flatMap(live, (slot) => (slot.member === undefined ? [] : [[slot.member.id, slot.name] as const])));
            const members = Array.map(derived.members, (member) => ({ instance: member.instance, managed: managedBy.get(member.id) }));
            const route = yield* storage.get<Routes.Stored>(Routes.key(label ?? apex));
            const selector = Routes.selectorFor(route, label);
            const decided = Managed.routed(members, phased, selector);
            // A login: the time the instances it may go to had no player starts over, so it is not taken for none
            // before its player shows in a report.
            if (wake) yield* Effect.forEach(Managed.routedTo(live, selector), (name) => storage.delete(`empty:${name}`), { concurrency: 1, discard: true });
            const starting = decided.coming || (wake && decided.wake !== undefined && (yield* wakeUp(decided.wake.name)));
            // Without `wake`, the route says when asking with it may help: a stopped instance would wake, within the
            // grant, so a relay asks past its cache only when that starts something.
            const wakes = starting || decided.wake === undefined ? false : yield* wakeable(decided.wake);
            const sleeping = wakes === true;
            // Nowhere to go and nothing coming: why, for the relay to tell the player.
            const unavailable = starting || sleeping || decided.instances.length > 0
              ? undefined
              : Managed.unavailable(Array.map(live, (slot) => ({ slot, phased: derived.phase(slot) })), selector, typeof wakes === "string" ? wakes : undefined);
            return {
              network,
              instances: decided.instances,
              ...(starting ? { starting: true } : {}),
              ...(sleeping ? { sleeping: true } : {}),
              ...(unavailable === undefined ? {} : { unavailable }),
            } satisfies Route;
          }),

        /**
         * The network's routes, the bare address first. New: the Worker calls it one deploy later (`apps/platform/api/AGENTS.md`).
         */
        routes: () => Effect.map(storage.list<Routes.Stored>({ prefix: Routes.prefix }), Routes.listed),

        /**
         * Claims or moves the route of `hostname` as `request` says (`Routes.decide`), and answers what happened. Read
         * and written in one transaction, as two requests for one hostname at once decide one after the other. New: the
         * Worker calls it one deploy later.
         */
        putRoute: (hostname: string, request: PutRoute) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            return yield* storage.transaction((txn) =>
              Effect.gen(function* () {
                const current = yield* txn.get<Routes.Stored>(Routes.key(hostname));
                const count = current === undefined ? (yield* txn.list<Routes.Stored>({ prefix: Routes.prefix })).size : 0;
                const decided = Routes.decide(current, count, request);
                if (decided._tag !== "Write") return decided;
                const last = yield* txn.get<number>(Routes.lastKey);
                const revision = Routes.nextRevision(last, now);
                const route = { selector: request.selector, revision } satisfies Routes.Stored;
                yield* txn.put({ [Routes.key(hostname)]: route, [Routes.lastKey]: revision });
                return { _tag: "Written" as const, route };
              })
            ).pipe(Effect.orDie);
          }),

        /**
         * Removes the route of `hostname`, only at `ifRevision` when given; what happened. New: the Worker calls it one
         * deploy later.
         */
        removeRoute: (hostname: string, ifRevision?: number) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const current = yield* txn.get<Routes.Stored>(Routes.key(hostname));
              const removal = Routes.decideRemoval(current, ifRevision);
              if (removal._tag === "Remove") yield* txn.delete(Routes.key(hostname));
              return removal;
            })
          ).pipe(Effect.orDie),

        /**
         * The members of the network `selector` picks that players may be sent to: a managed instance's member only
         * while the instance is `Ready`, as for a route (`Managed.eligible`).
         */
        select: (selector: LabelSelector.LabelSelector) =>
          Effect.gen(function* () {
            const derived = yield* phases;
            const live = yield* liveSlots;
            const phased = Array.map(live, (slot) => ({ slot, phase: derived.phase(slot).phase }));
            const managedBy = new Map(Array.flatMap(live, (slot) => (slot.member === undefined ? [] : [[slot.member.id, slot.name] as const])));
            const members = Array.map(derived.members, (member) => ({ instance: member.instance, managed: managedBy.get(member.id) }));
            return Instances.select(Managed.eligible(members, phased), selector);
          }),

        /**
         * Creates the managed instance `name` of `network`, or answers it as it is if it has this spec (`Managed.ensure`),
         * and tells its host.
         */
        ensure: (network: string, name: string, request: Wire.EnsureRequest) =>
          Effect.tap(atomically(Effect.gen(function* () {
            // The network's version first: a change committed after it makes this one's commit `Stale`.
            const read = yield* at;
            const before = yield* fullSlot(name);
            const time = yield* conditions(name, read);
            const ensured = Managed.ensure(before, name, request, time);
            switch (ensured._tag) {
              case "Created": {
                const shown = yield* presented(ensured.slot);
                const stored = withInput(shown);
                yield* commit(time.version, { name: network, ...stored.records, ...volumeRecords(ensured.volumes) }, stored.removed);
                yield* tellHost(shown);
                return { _tag: "Created" as const, record: yield* recordFor(shown) };
              }
              case "Unchanged":
                return { _tag: "Unchanged" as const, record: yield* recordFor(ensured.slot) };
              default:
                return ensured.limit === undefined ? { _tag: ensured._tag, reason: ensured.reason } : { _tag: ensured._tag, reason: ensured.reason, limit: ensured.limit };
            }
          })), (result) => (result._tag === "Created" ? reconcile : Effect.void)),

        /**
         * The instance `ref` names (a managed one by name, a member by key id) as the API shows it. With `after`, once
         * what it shows changed past it (a managed instance's `resourceVersion`; a joined member's, as the list's), or
         * after `wait` seconds (at most 25).
         */
        get: (ref: string, after?: number, wait?: number) =>
          Effect.gen(function* () {
            const until = (yield* Clock.currentTimeMillis) + Math.min(Math.max(wait ?? longestWait, 0), longestWait) * 1000;
            while (true) {
              // Taken before the read, so a change between the read and the wait still wakes it.
              const next = changes.next;
              const found = yield* recordOf(ref);
              if (found === undefined) return { _tag: "NotFound" as const };
              const { record, resourceVersion, changesAt } = found;
              if (after === undefined || resourceVersion > after) return { _tag: "Found" as const, record };
              const now = yield* Clock.currentTimeMillis;
              if (until <= now) return { _tag: "Found" as const, record };
              // Woken by a change, or when its phase changes by time alone.
              yield* Effect.timeoutOption(Deferred.await(next), Math.min(until, changesAt ?? until) - now);
            }
          }),

        /**
         * The network's instances `selector` picks (`listing`), with the network's counter (`rv`) as their
         * `resourceVersion`. With `after`, once one of them changed past it or one it picked left the list, or after
         * `wait` seconds (at most 25); at once for an `after` older than the removals it remembers (`removalLog`).
         */
        watch: (selector: LabelSelector.LabelSelector, after?: number, wait?: number) =>
          Effect.gen(function* () {
            const until = (yield* Clock.currentTimeMillis) + Math.min(Math.max(wait ?? longestWait, 0), longestWait) * 1000;
            while (true) {
              // Taken before the read, so a change between the read and the wait still wakes it.
              const next = changes.next;
              const read = (yield* storage.get<number>("rv")) ?? 0;
              const { instances, changedAfter, changesAt, version } = yield* listing(selector, after);
              const resourceVersion = Math.max(read, version ?? 0);
              const answer = { resourceVersion, instances };
              if (after === undefined || changedAfter || resourceVersion - after > removalLog) return answer;
              if (yield* leftAfter(selector, after)) return answer;
              const now = yield* Clock.currentTimeMillis;
              if (until <= now) return answer;
              // Woken by a change, or when one of them changes by time alone.
              yield* Effect.timeoutOption(Deferred.await(next), Math.min(until, changesAt ?? until) - now);
            }
          }),

        /**
         * Changes the managed instance `ref` names (`Managed.set`): a new generation lets its key go, which the Worker
         * then has the directory let go (`retired`); new labels reach its member at once. A key id is refused: a joined
         * instance has nothing to set, and a managed one is changed by its name.
         */
        set: setAndReconcile,

        /**
         * Deletes the managed instance `ref` names (only at generation `ifGeneration`, if given): its key goes at once,
         * which the Worker then has the directory let go (`retired`), and its host gets it `Gone`. A joined member's key
         * id takes it out of the network, as `remove` does; the key of a managed instance is refused, as that instance
         * is deleted by its name.
         */
        destroy: (ref: string, ifGeneration?: number) =>
          Effect.tap(atomically(Effect.gen(function* () {
            const time = yield* at;
            const target = yield* resolve(ref);
            switch (target._tag) {
              case "None":
                return { _tag: "NotFound" as const, reason: `No instance ${ref}` };
              case "Bound":
                return { _tag: "Conflict" as const, reason: `${ref} is the key of the managed instance ${target.name}: delete or replace it by its name` };
              case "Joined": {
                yield* remove(ref, target.membership.epoch, "Removed from the network");
                // Whether the `join` that let it in is still there, and so lets it in again.
                const via = target.membership.rule;
                const join = via !== undefined && (yield* holdsJoin(via));
                return { _tag: "Removed" as const, retired: { id: ref, epoch: target.membership.epoch }, ...(join && via !== undefined ? { join: via } : {}) };
              }
            }
            const removed = Managed.remove(target.slot, ifGeneration, time);
            if (removed._tag !== "Removed") return { _tag: removed._tag, reason: removed.reason };
            if (removed.changed) {
              const shown = yield* presented(removed.slot);
              const retire = yield* retiring(removed.retired);
              const index = tokenIndex(shown.name, target.slot, shown);
              yield* commit(time.version, { ...slotRecord(shown), ...retiredRecord(shown.name, removed.retired), ...retire.records, ...index.records }, [...retire.removed, ...index.removed]);
              if (removed.retired !== undefined) yield* closeKey(removed.retired.id, "The instance was deleted");
              yield* tellHost(removed.slot);
            }
            return { _tag: "Deleted" as const, ...unboundOf(removed.retired) };
          })), (result) => (result._tag === "Deleted" ? reconcile : Effect.void)),

        /** The hosts the network grants, with their grants, what they said they serve, and whether a socket of theirs is open. */
        hosts: () =>
          Effect.gen(function* () {
            const stored = yield* hostRecords;
            const records = new Map(stored);
            const uses = yield* usedHosts;
            const open = yield* openHosts;
            return Array.map(Array.sort([...new Set([...records.keys(), ...uses])], Order.String), (host) => {
              const record = records.get(host);
              return {
                host,
                uses: uses.has(host),
                ...(record === undefined ? {} : { grant: record.grant }),
                ...(record?.capabilities === undefined ? {} : { capabilities: record.capabilities }),
                connected: open.has(host),
              };
            });
          }),

        /**
         * Closes the sockets of `host` (a host whose key was revoked or that was deleted): it is no longer who it was,
         * so what it opened under that key ends at once, and its instances stay as they are until it reconnects.
         */
        closeHost: (host: string) =>
          Effect.gen(function* () {
            for (const socket of yield* state.getWebSockets(hostTag(host))) {
              socket.serializeAttachment(null);
              yield* socket.close(revoked, "The host's key was revoked");
            }
          }),

        /** When a grant ends by time alone (`reconcile`): the instances it no longer covers stop. */
        alarm: () => reconcile,

        /** The plan as of now (`reconcile`), for the Worker to run after a change of the hosts the network uses. */
        reconcile: () => reconcile,

        /**
         * Sets what the network grants `host` (`grant`), or takes it away (`undefined`, `takeGrant`), as change
         * `seq` of the host's index (`Hosts`, `HostIndex.ts`), in the same commit as the number of that change and the
         * grant it set: a change older than the last one applied, or another of its number, is `Superseded`, names the
         * number applied and changes nothing; the same one applied again is `Done` and answers what it did the first
         * time, whether the host had a grant before.
         */
        setGrant: (host: string, grant: Wire.Grant | undefined, seq: number) =>
          Effect.tap(
            grant === undefined
            ? takeGrant(host, seq)
            : atomically(Effect.gen(function* () {
              const time = yield* at;
              // The network's half: a grant of a host it does not use is not applied (a revoke always is).
              if (!(yield* usedHosts).has(host)) return { _tag: "Unused" as const };
              const last = yield* storage.get<HostIndex.Fence>(`hostSeq:${host}`);
              const fenced = HostIndex.fence(last, seq, grant);
              if (fenced._tag !== "Apply") return fenced;
              const record = yield* storage.get<Managed.HostRecord>(`host:${host}`);
              const had = record !== undefined;
              yield* commit(time.version, { [`host:${host}`]: { ...record, grant }, [`hostSeq:${host}`]: HostIndex.fenceOf(seq, grant, had) });
              return { _tag: "Applied" as const, had };
            })),
            // What the grant moved: instances it no longer covers stop, those it now covers run.
            (result) => (result._tag === "Applied" || result._tag === "Done" ? reconcile : Effect.void),
          ),

        /**
         * A token for the generation `generation` of the managed instance `name`, which the host `host` runs, as only
         * its digest (`digest`; the Worker makes the token and keeps it out of here): good for `Managed.enrollFor`, in
         * place of any earlier one of the instance (`Managed.enroll`), indexed by its digest (`tokenIndex`). A slot
         * with a key gets one only as a re-key of that key (`rekey`), as after its instance lost it: the same write
         * lets the key go in the network (`retiring`), and the Worker has the directory let it go (`retired`).
         * `Bound`, with the key, without `rekey` or for another key; `Fenced` for another generation; `NotAssigned` for
         * an instance this host does not run, or a host the network no longer grants. New: the Worker calls it one
         * deploy later (`apps/platform/api/AGENTS.md`).
         */
        enroll: (name: string, generation: number, host: string, digest: string, rekey?: string) =>
          Effect.gen(function* () {
            const enrolled = yield* atomically(Effect.gen(function* () {
              const time = yield* at;
              if ((yield* storage.get<Managed.HostRecord>(`host:${host}`)) === undefined) return { _tag: "NotAssigned" as const };
              const stored = yield* storage.get<Managed.Stored>(`managed:${name}`);
              const result = Managed.enroll(stored, generation, host, digest, time, rekey);
              if (result._tag !== "Token") return result;
              // A re-key changes what the instance shows (its member, its phase); a first token changes nothing shown.
              const slot = result.retired === undefined ? result.slot : yield* presented(result.slot);
              const retire = yield* retiring(result.retired);
              const index = tokenIndex(name, stored, slot);
              yield* commit(time.version, { ...slotRecord(slot), ...retiredRecord(name, result.retired), ...retire.records, ...index.records }, [...retire.removed, ...index.removed]);
              return { ...result, slot };
            }));
            if (enrolled._tag !== "Token") return enrolled;
            if (enrolled.retired !== undefined) {
              yield* closeKey(enrolled.retired.id, "The instance was given a new key");
              yield* tellHost(enrolled.slot);
            }
            return { _tag: "Token" as const, expiresAt: enrolled.expiresAt, ...unboundOf(enrolled.retired) };
          }),

        /**
         * The key `id` shows the enrollment token whose digest is `digest` (`Managed.enrollment`), found by its digest
         * (`enroll:<digest>`): the grant it joins with, as that managed instance's generation, which `admit` fences
         * again and spends. `Unknown` for a token of no instance, replaced, run out or spent, and for a key bound to
         * another of the network's instances. Writes nothing. New: the Worker calls it one deploy later
         * (`apps/platform/api/AGENTS.md`).
         */
        enrollment: (digest: string, id: string) =>
          Effect.gen(function* () {
            const name = yield* storage.get<string>(`enroll:${digest}`);
            if (name === undefined) return { _tag: "Unknown" as const };
            const stored = yield* storage.get<Managed.Stored>(`managed:${name}`);
            const membership = yield* storage.get<Membership.Membership>(`membership:${id}`);
            const now = yield* Clock.currentTimeMillis;
            return Managed.enrollment(stored, digest, now, membership?.instance?.name);
          }),

        /**
         * What the host `host` saw of its instances (`Managed.observe`), each instance in one change: only its own
         * host's word counts, and only for the instance's current generation. A deleted instance its host saw gone
         * becomes a tombstone for good: its input goes, and the list's long-polls hear it leave (`removed:<rv>`). The
         * keys of instances without volumes it retired (`retired:<name>:<id>`) that are gone with their generation
         * (`Managed.forgettable`) and not let in again it answers, of every instance, on every observation
         * (`forgettable`), for the Worker to have the directory forget them (`forget`) and then the network
         * (`forgotten`), so a Worker that stops between the two, or a directory not done with one yet, finds them
         * again with the host's next observation. `NotGranted` for a host the network neither grants
         * nor runs an instance on. New: the Worker calls it one deploy later (`apps/platform/api/AGENTS.md`).
         */
        observe: (host: string, observations: ReadonlyArray<Wire.Observed>) =>
          Effect.gen(function* () {
            const granted = (yield* storage.get<Managed.HostRecord>(`host:${host}`)) !== undefined;
            const live = yield* liveSlots;
            if (!granted && !Array.some(live, (slot) => slot.host === host)) return { _tag: "NotGranted" as const };
            for (const name of Array.dedupe(Array.map(observations, (observed) => observed.name))) {
              yield* atomically(Effect.gen(function* () {
                const time = yield* at;
                const before = yield* storage.get<Managed.Stored>(`managed:${name}`);
                // In the order the host saw them: the last word on the current generation counts.
                const next = Array.reduce(Array.filter(observations, (observed) => observed.name === name), before, (stored, observed) => {
                  const result = Managed.observe(stored, host, observed, time);
                  return result._tag === "Observed" ? result.stored : stored;
                });
                if (next === undefined || next === before) return;
                // Gone for good: the next instance by its name starts at a later generation, with an input of its own.
                const leaving = !Managed.live(next) && Managed.live(before) ? yield* removal(time.version, Managed.labelsOf(before)) : undefined;
                const shown = Managed.live(next) ? yield* presented(next) : undefined;
                const index = tokenIndex(name, before, next);
                const records = shown === undefined ? { [`managed:${name}`]: next, ...leaving?.records } : slotRecord(shown);
                const deleted = shown !== undefined ? [] : [`input:${name}`, ...(leaving?.removed ?? [])];
                yield* commit(time.version, { ...records, ...index.records }, [...deleted, ...index.removed]);
              }));
            }
            return { _tag: "Observed" as const, forget: yield* forgettable };
          }),

        /**
         * The retired keys the Worker asked the directory to forget, after `observe` answered them, with what it answered
         * (`directory`, `Membership.forgetting`): the network forgets them too, unless it let one in again meanwhile.
         * `Forgotten`: the key and what it kept of it (`left:<id>`) go. `Elsewhere`: the key goes, `left:<id>` stays, so
         * the pointer the directory kept at a later admission still finds the key gone here and its next join or
         * connection lets it go. `Pending`: it stays, for an observation to ask again once it waited
         * (`Managed.postponed`). New: the Worker calls it
         * one deploy later (`apps/platform/api/AGENTS.md`).
         */
        forgotten: (retired: ReadonlyArray<Retiree & { readonly directory: Membership.Forgetting }>) =>
          atomically(Effect.gen(function* () {
            const time = yield* at;
            const removed: Array<string> = [];
            const waiting: { [key: string]: Managed.Retired } = {};
            let postponing = false;
            for (const { name, id, epoch, directory } of retired) {
              const stored = yield* storage.get<Managed.Stored>(`managed:${name}`);
              const kept = yield* storage.get<Managed.Retired>(`retired:${name}:${id}`);
              if (kept === undefined || kept.epoch !== epoch || !Managed.forgettable(stored, kept)) continue;
              if ((yield* storage.get(`membership:${id}`)) !== undefined) continue;
              if (directory === "Pending") {
                waiting[`retired:${name}:${id}`] = Managed.postponed(kept, time.now);
                postponing = true;
                continue;
              }
              removed.push(`retired:${name}:${id}`);
              const gone = yield* storage.get<Membership.Gone>(`left:${id}`);
              if (directory === "Forgotten" && gone?.epoch === epoch) removed.push(`left:${id}`);
            }
            if (removed.length > 0 || postponing) yield* commit(time.version, waiting, removed);
          })),

        /**
         * How the key `id` stands by the admission `epoch` (`Membership.standing`), and whether it is a member as a
         * managed instance's key (`bound`), which joins by its instance's token only and belongs to this network.
         * New: the Worker calls it one deploy later (`apps/platform/api/AGENTS.md`).
         */
        held: (id: string, epoch: number) =>
          Effect.map(seat(id), (current) => {
            const standing = Membership.standing(current, epoch);
            return { standing, bound: standing === "member" && current.member?.instance !== undefined };
          }),

        /**
         * Admits the key `id` by the admission `epoch`, in place of an older one: a member from now on, its channel
         * welcomed and told its bundles. `Stale`, with the latest admission the network knows, for one it let go
         * already or older than the member's. With an OIDC rule, only while the rule is there (`NoRule`), so a rule
         * removed while a key joined by it lets nobody in. With an invite, not the one of a membership it let go
         * (`Spent`), so a server taken out stays out however its join's steps interleaved with the removal. As a
         * managed instance (`grant.instance`), only for its current generation and as its one key (`Fenced`,
         * `Membership.fits`); the same write binds the key to the instance and spends its token (`Managed.bind`).
         */
        admit: (id: string, grant: Grant, epoch: number) =>
          atomically(Effect.gen(function* () {
            const time = yield* at;
            const current = yield* seat(id);
            const rule = grant.rule;
            // The `join` that let it in must still be there: a rule taken back while a key joined by it lets nobody in.
            const ruleGone = rule !== undefined && !(yield* holdsJoin(rule));
            const slot = grant.instance === undefined ? undefined : yield* storage.get<Managed.Stored>(`managed:${grant.instance.name}`);
            const instance = grant.instance === undefined ? undefined : Managed.place(slot, grant.instance, id, current.member?.instance?.name, time.now);
            const admission = Membership.admission(current, { epoch, invite: grant.invite, ruleGone, instance });
            if (admission._tag !== "Admitted") return admission;
            const instanceSlot = grant.instance !== undefined && Managed.live(slot) ? slot : undefined;
            const membership = {
              epoch,
              // An instance's labels are its slot's now, not what they were when its host asked for the token.
              labels: instanceSlot?.labels ?? grant.labels,
              ...(rule === undefined ? {} : { rule }),
              ...(grant.invite === undefined ? {} : { invite: grant.invite }),
              ...(grant.instance === undefined ? {} : { instance: { name: grant.instance.name, generation: grant.instance.generation } }),
            } satisfies Membership.Membership;
            const bound = instanceSlot === undefined ? undefined : Managed.bind(instanceSlot, id, epoch, time);
            const index = bound === undefined ? undefined : tokenIndex(bound.name, instanceSlot, bound);
            yield* commit(time.version, { [`membership:${id}`]: membership, ...(bound === undefined ? {} : slotRecord(bound)) }, index?.removed);
            if (bound !== undefined) yield* tellHost(bound);
            const assignments = yield* assigned;
            const network = yield* storage.get<string>("name");
            for (const socket of yield* state.getWebSockets(id)) {
              if (socket.deserializeAttachment<string>() !== id) continue;
              if (network !== undefined) yield* welcome(socket, id, network, membership);
              yield* offer(socket, assignments);
            }
            return admission;
          })),

        /**
         * Lets the key `id` go by its admission `epoch`, as it entered another network or this one never admitted it
         * by that admission: a member by it or an older one is out, and that admission never admits it.
         */
        leave: (id: string, epoch: number, reason: string) =>
          Effect.gen(function* () {
            const member = yield* atomically(Effect.gen(function* () {
              const time = yield* at;
              const current = yield* seat(id);
              const next = Membership.leave(current, epoch);
              if (current.member !== undefined && next.member === undefined) return true;
              if (next.left !== current.left) yield* commit(time.version, { [`left:${id}`]: Membership.gone(next) });
              return false;
            }));
            if (member) return yield* remove(id, epoch, reason);
          }),

        /** Whether `id` is a member by the admission `epoch`, the directory's, or one before it that it replaces. */
        member: (id: string, epoch: number) => Effect.map(seat(id), (current) => Membership.standing(current, epoch) === "member"),

        /**
         * Whether `who` has one of `roles` on the network (`Access.can`, one engine check, no row read while the
         * network's tuples are cached), or why not: `free` when nothing of the network is stored or marked, so the
         * network does not exist yet. `settle` says the outbox holds changes the account object's index has yet to
         * take (`pending`, `acked`). New: the Worker calls it one deploy later (`apps/platform/api/AGENTS.md`).
         */
        authorize: (network: string, roles: ReadonlyArray<Roles.Role>, who: Access.Who) =>
          Effect.gen(function* () {
            const allowed = yield* Access.can(permissions, { scope: Access.networkScope(network), roles, who }).pipe(Effect.orDie);
            if (allowed) return { allowed: true as const, settle: backlog.value };
            const free = !(yield* taken(network));
            const held = free ? [] : yield* tuples(network);
            const owned = Array.some(Access.grantsOf(Access.networkScope(network), held), (grant) => grant.role === "owner");
            return { allowed: false as const, free, owned, settle: backlog.value };
          }),

        /** The network's roles: every tuple of its object, sorted. New: the Worker calls it one deploy later. */
        access: (network: string) =>
          Effect.gen(function* () {
            const held = yield* tuples(network);
            return { grants: Access.grantsOf(Access.networkScope(network), held), settle: backlog.value };
          }),

        /**
         * Gives and takes back roles in one transaction with the network's version (`commit`), so an admission that
         * read the network before sees the change and asks again. The change is planned against what the object holds
         * (`Access.plan`): `BadRequest` for a role or subject it does not take or an OIDC rule that is not there,
         * `Conflict` for a change that leaves it without an owner or past `Roles.maxGrants`. The keys a `join` that is
         * taken back let in go with it (`evicted`, which the Worker has the directory let go). New: the Worker calls it
         * one deploy later.
         */
        change: (network: string, asked: Access.Change) =>
          Effect.tap(atomically(Effect.gen(function* () {
            const time = yield* at;
            const scope = Access.networkScope(network);
            const held = yield* tuples(network);
            const existing = Access.grantsOf(scope, held);
            const planned = Access.plan(scope, existing, asked);
            if (planned._tag !== "Plan") return planned;
            const known = new Set(Array.map([...(yield* storage.list({ prefix: ruleKeyPrefix })).keys()], (key) => String.slice(key, ruleKeyPrefix.length)));
            const missing = Array.findFirst(planned.adds, (grant) => String.startsWith(grant.subject, "oidc:") && !known.has(String.slice(grant.subject, "oidc:".length)));
            if (Option.isSome(missing)) {
              return { _tag: "BadRequest" as const, reason: `${network} has no OIDC rule ${String.slice(missing.value.subject, "oidc:".length)}: make it first (mk oidc set)` };
            }
            if (planned.adds.length === 0 && planned.removes.length === 0) return { _tag: "Changed" as const, added: [], removed: [], evicted: [] };
            const gone = Array.map(Array.filter(planned.removes, (grant) => grant.role === "join"), (grant) => grant.subject);
            const evicted = yield* admittedBy(gone);
            yield* commit(time.version, { name: network }, [], Access.write(permissions, scope, { adds: planned.adds, removes: planned.removes }).pipe(Effect.orDie));
            backlog.value = true;
            yield* letGo(evicted);
            return { _tag: "Changed" as const, added: planned.adds, removed: planned.removes, evicted };
          })),
          // The hosts the network uses are its half of their grants: the instances on one it stopped using stop, those on one it uses now run.
          (result) => (result._tag === "Changed" && Array.some([...result.added, ...result.removed], (grant) => grant.role === "uses") ? reconcile : Effect.void),
          ),

        /** The network's OIDC rules, with their ids. New: the Worker calls it one deploy later. */
        oidcRules: () =>
          Effect.map(storage.list<Roles.OidcRule>({ prefix: ruleKeyPrefix }), (stored) =>
            Array.map([...stored], ([key, rule]) => ({ id: String.slice(key, ruleKeyPrefix.length), rule }))),

        /** One OIDC rule. */
        rule: (id: string) => storage.get<Roles.OidcRule>(`${ruleKeyPrefix}${id}`),

        /**
         * Makes or replaces an OIDC rule, in a change of the network's version: an admission by the rule that read it
         * before commits no more. A rule that takes other tokens than it did (issuer, audience, subject or keys) lets
         * go the keys it let in, as a rule taken back does; `Full` at `Roles.maxOidcRules`. New: the Worker calls it
         * one deploy later.
         */
        setRule: (network: string, id: string, rule: Roles.OidcRule) =>
          atomically(Effect.gen(function* () {
            const time = yield* at;
            const before = yield* storage.get<Roles.OidcRule>(`${ruleKeyPrefix}${id}`);
            if (before === undefined && (yield* storage.list({ prefix: ruleKeyPrefix, limit: Roles.maxOidcRules })).size >= Roles.maxOidcRules) {
              return { _tag: "Full" as const, max: Roles.maxOidcRules };
            }
            const evicted = before === undefined || Identity.sameTokens(before, rule) ? [] : yield* admittedBy([`oidc:${id}`]);
            yield* commit(time.version, { [`${ruleKeyPrefix}${id}`]: rule, name: network });
            yield* letGo(evicted);
            return { _tag: "Set" as const, evicted };
          })),

        /**
         * Takes an OIDC rule back with every role that names it and the keys it let in, in one step of the network.
         * Whether there was a rule or anything of it; asked again, it removes what is left. New: the Worker calls it
         * one deploy later.
         */
        removeRule: (network: string, id: string) =>
          Effect.gen(function* () {
            const subject = `oidc:${id}`;
            const scope = Access.networkScope(network);
            // A change of the network's version: an admission by the rule that read it there commits no more.
            const removed = yield* atomically(Effect.gen(function* () {
              const time = yield* at;
              const all = yield* tuples(network);
              const held = Array.filter(Access.grantsOf(scope, all), (grant) => grant.subject === subject);
              const had = (yield* storage.get(`${ruleKeyPrefix}${id}`)) !== undefined;
              if (!had && held.length === 0) return false;
              yield* commit(time.version, {}, [`${ruleKeyPrefix}${id}`], Access.write(permissions, scope, { adds: [], removes: held }).pipe(Effect.orDie));
              backlog.value = backlog.value || held.length > 0;
              return true;
            }));
            const evicted = yield* admittedBy([subject]);
            yield* letGo(evicted);
            return { removed, evicted };
          }),

        /**
         * Whether any of `candidates`, the subjects a token showed (`oidc:<id>` of rules it matches, `servers:<network>`
         * of the member that signed it), has a `join` here, and the first that has. The engine's check, with what the
         * token proves for this one call. New: the Worker calls it one deploy later.
         */
        joinedBy: (network: string, candidates: ReadonlyArray<{ readonly subject: string; readonly who: Access.Who }>) =>
          Effect.gen(function* () {
            for (const candidate of candidates) {
              if (yield* Access.can(permissions, { scope: Access.networkScope(network), roles: ["join"], who: candidate.who })) return candidate.subject;
            }
            return undefined;
          }).pipe(Effect.orDie),

        /**
         * The role changes the account object's index has yet to take (the owners), at most 100, numbered, with the
         * source they are delivered under, and the number to acknowledge once delivered (`acked`). New: the Worker
         * calls it one deploy later.
         */
        pending: () =>
          Effect.gen(function* () {
            const entries = yield* permissions.shard.outbox.pending(PermissionsOutbox.defaultBatch).pipe(Effect.orDie);
            const last = Array.last(entries);
            return { source: permissions.shard.outbox.source, entries: Access.indexed(entries), ...(Option.isSome(last) ? { last: last.value.seq } : {}) };
          }),

        /** Forgets the outbox up to `seq`, which the index took. New: the Worker calls it one deploy later. */
        acked: (seq: number) =>
          Effect.gen(function* () {
            yield* permissions.shard.outbox.ack(seq);
            backlog.value = (yield* permissions.shard.outbox.pending(1)).length > 0;
          }).pipe(Effect.orDie),

        /** The account that made the network, if one did: whose free hosting counts for it (`MINEKUBE_DEFAULT_HOST`). */
        founder: () => storage.get<Player>("founder"),

        /**
         * Marks a network an admin invites servers into, so no account takes it (`create`) while nothing else of it is
         * stored yet.
         */
        use: () => storage.put("used", true),

        /**
         * Makes `player` the owner of a network nobody has: no role, nothing else of it stored or marked (`use`). Taken
         * otherwise, also by the same player, so a typo never silently picks up an old network. The owner's role is
         * written in the transaction that makes it the founder; the Worker then settles the index (`pending`).
         */
        establish: (network: string, player: Player) =>
          atomically(Effect.gen(function* () {
            const time = yield* at;
            if ((yield* storage.get<Player>("founder")) !== undefined) return false;
            if (yield* taken(network)) return false;
            const owner = { role: "owner", subject: `account:${player.id}` } as const;
            yield* commit(time.version, { founder: player, name: network }, [], Access.write(permissions, Access.networkScope(network), { adds: [owner], removes: [] }).pipe(Effect.orDie));
            backlog.value = true;
            return true;
          })),

        /**
         * Assigns `revision` to `selector` (normalized), in place of the selector's previous one, which the assignment
         * remembers for a rollback, and tells every connected instance what it runs now. A revision stored before keeps
         * when it was made, by whom and how it was described.
         */
        publish: (revision: Revision, selector: string, by: string) => publish(revision, selector, by),

        /**
         * Points `selector` (normalized) back at an earlier revision: the one named by `ref` (`find`), else the one its
         * assignment ran before. Reads and assigns in one call, so a deployment at the same time comes before or after
         * it, never in between. New: the Worker calls it one deploy later (`apps/platform/api/AGENTS.md`).
         */
        rollback: (selector: string, by: string, ref?: string) =>
          Effect.gen(function* () {
            if (ref !== undefined) {
              const named = yield* find(ref);
              if (named._tag !== "Found") return named;
              return { _tag: "Found", revision: yield* publish(named.revision, selector, by) } satisfies Revisions.Rollback;
            }
            const current = yield* storage.get<Assignment>(`assignment:${selector}`);
            if (current === undefined) return { _tag: "Unassigned" } satisfies Revisions.Rollback;
            if (current.previous === undefined) return { _tag: "NoPrevious", running: current.revision } satisfies Revisions.Rollback;
            const before = yield* storage.get<Revision>(`revision:${current.previous}`);
            if (before === undefined) return { _tag: "Missing" } satisfies Revisions.Rollback;
            return { _tag: "Found", revision: yield* publish(before, selector, by) } satisfies Revisions.Rollback;
          }),

        /**
         * Stores `revision` without assigning it (`mk versions upload`); one stored before stays as it was. New: the
         * Worker calls it one deploy later (`apps/platform/api/AGENTS.md`).
         */
        store: (revision: Revision) =>
          Effect.gen(function* () {
            const kept = yield* storage.get<Revision>(`revision:${revision.id}`);
            if (kept !== undefined) return kept;
            yield* storage.put(`revision:${revision.id}`, revision);
            return revision;
          }),

        /**
         * Ends the assignment of `selector` (normalized), if there is one, and tells every connected instance what it
         * runs now: what the other assignments give it. The revision stays, to assign again.
         */
        unpublish: (selector: string) =>
          Effect.gen(function* () {
            const assignment = yield* storage.get<Assignment>(`assignment:${selector}`);
            if (assignment === undefined) return undefined;
            yield* storage.delete(`assignment:${selector}`);
            const current = yield* assigned;
            for (const socket of yield* state.getWebSockets()) yield* offer(socket, current);
            return assignment;
          }),

        /**
         * The revision `ref` names among all of the network's: its id, or the start of one. New: the Worker calls it one
         * deploy later (`apps/platform/api/AGENTS.md`).
         */
        find: (ref: string) => find(ref),

        /**
         * Whether a revision is assigned to any selector, so the network's servers run something: what a login server
         * shows its owner. One read of one record. New: the Worker calls it one deploy later (`apps/platform/api/AGENTS.md`).
         */
        deployed: () => Effect.map(storage.list({ prefix: "assignment:", limit: 1 }), (assignments) => assignments.size > 0),

        /** What runs where, and the latest revisions, newest first. */
        revisions: () =>
          Effect.gen(function* () {
            const { assignments } = yield* assigned;
            const revisions = [...(yield* storage.list<Revision>({ prefix: "revision:" })).values()];
            return {
              assignments: assignments.sort((a, b) => b.at - a.at),
              revisions: revisions.sort((a, b) => b.createdAt - a.createdAt).slice(0, 50),
            };
          }),

        /** Whether the member `id` is one the network made for itself: a managed instance, or a server an invite let in. */
        vouched: (id: string) =>
          Effect.map(storage.get<Membership.Membership>(`membership:${id}`), (member) => member !== undefined && (member.instance !== undefined || member.invite !== undefined)),

        /** The ids of the network's members: its key set, and the instances that may open streams to each other. */
        members: () => Effect.map(storage.list({ prefix: "membership:" }), (stored) => Array.map([...stored.keys()], (key) => String.slice(key, "membership:".length))),

        /**
         * A control channel (its id checked by the Worker, which also passes the relays and the admission the
         * directory points the key here by), for members by that admission only. A key the network let go gets
         * `notMember`, one whose admission is yet to admit it `admitting`; the Worker sends either to the directory.
         *
         * Or a host's socket (`hostHeader`, the host the Worker checked), while the network grants that host or the host
         * still runs an instance of it (a grant taken back stops them, which the host hears here): once the host said what
         * it serves (`Capabilities`), it gets every instance it runs (`Snapshot`), then each change (`Changed`). Pings
         * are answered without waking the object.
         */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const network = request.headers[networkHeader];
          const host = request.headers[hostHeader];
          if (host !== undefined) {
            const record = yield* storage.get<Managed.HostRecord>(`host:${host}`);
            const live = yield* liveSlots;
            const runs = Array.some(live, (slot) => slot.host === host);
            if (record === undefined && !runs) return HttpServerResponse.text(`${network ?? "This network"} grants this host nothing`, { status: 403 });
            for (const earlier of yield* state.getWebSockets(hostTag(host))) {
              earlier.serializeAttachment(null);
              yield* earlier.close(4000, "Replaced by a newer connection");
            }
            const [response, socket] = yield* Cloudflare.upgrade({ tags: [hostTag(host)] });
            socket.serializeAttachment(hostPending(host));
            yield* state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
            const now = yield* Clock.currentTimeMillis;
            yield* storage.put("name", network);
            yield* updateHost(host, (granted) => ({ ...granted, openedAt: now }));
            // Its instances' phases may change: one lost is back.
            yield* changed;
            return response;
          }
          const id = request.headers[proofHeaders.id] ?? "";
          const epoch = Number(request.headers[epochHeader] ?? "0");
          const current = yield* seat(id);
          const standing = Membership.standing(current, epoch);
          if (standing === "pending") return HttpServerResponse.text("The network has yet to admit this key", { status: admitting });
          if (standing === "gone" || current.member === undefined) return HttpServerResponse.text("Not a member of this network", { status: notMember });
          const member = current.member;
          const relays = yield* Schema.decodeEffect(RelaysJson)(request.headers[relaysHeader] ?? "[]").pipe(Effect.orDie);
          yield* storage.put({ name: network, relays });
          for (const earlier of yield* state.getWebSockets(id)) yield* earlier.close(4000, "Replaced by a newer connection");
          const [response, socket] = yield* Cloudflare.upgrade({ tags: [id] });
          socket.serializeAttachment(id);
          yield* welcome(socket, id, network ?? "", member);
          return response;
        }),

        webSocketMessage: Effect.fn(function* (socket: Cloudflare.WebSocket, message: string | Uint8Array) {
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);
          const host = hostOf(socket.deserializeAttachment<string>());
          yield* (host === undefined ? received(socket, text) : hostSaid(socket, host, text)).pipe(
            Effect.catch((error) => Effect.logWarning(`A ${host === undefined ? "control" : "host"} message was not understood: ${error.message}`)),
          );
        }),

        webSocketClose: Effect.fn(function* (socket: Cloudflare.WebSocket, code: number, reason: string) {
          const host = hostOf(socket.deserializeAttachment<string>());
          socket.serializeAttachment(null);
          // A host whose last socket closed, not one replaced by a newer one (let go), may be lost (`Managed.phase`).
          if (host !== undefined && !(yield* openHosts).has(host)) {
            const now = yield* Clock.currentTimeMillis;
            yield* updateHost(host, (record) => ({ ...record, closedAt: now }));
          }
          // A member's closed: it shows offline now. A host's: its instances may be lost in a while.
          yield* changed;
          yield* socket.close(code === 1005 ? 1000 : code, reason);
        }),
      };
    }));
  }),
) {}

/**
 * One host's index of the networks that grant it (`HostIndex.ts`): `network:<name>` with the latest change asked of
 * that network's grant and the grant the network applied, `pending:<name>` while that change is still to apply, `seq`
 * the number of the last change asked, `rv` the counter of what the host sees, which each applied change of it moves,
 * and `capacity` what the host says its grants may add up to. Both numbers only grow, at least to the time in
 * milliseconds (`HostIndex.nextNumber`), even past records this object lost. Long-polls wait here for `rv` to move.
 * The `Network` objects hold the grants themselves; this object is written before them and after, so a change it holds
 * as pending is applied again until the network has it (or, for a network that does not use the host yet, until it does:
 * at most `HostIndex.maxPending` wait). It also holds the host's identity (`key`: the public key it enrolled, and when;
 * `enroll`: the SHA-256 of the one enrollment code that works, and its expiry), the one place the Worker reads a host's
 * key from, on every request, so that revoking it (`revokeKey`) or deleting the host (`wipe`) stops the host at once.
 */
export class Hosts extends Cloudflare.DurableObject<Hosts>()(
  "Hosts",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // Alchemy's two phases: the class sets up once, then returns the Effect each instance runs.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the Durable Object API takes an Effect of an Effect.
    return Effect.sync(() => {
      const storage = state.storage;

      /** Completes on the next change of what the host sees, for the long-polls waiting for one. */
      const changes = { next: Deferred.makeUnsafe<void>() };
      const changed = Effect.sync(() => {
        const done = changes.next;
        changes.next = Deferred.makeUnsafe<void>();
        Deferred.doneUnsafe(done, Effect.void);
      });

      const entriesOf = (entries: ReadonlyMap<string, HostIndex.Entry>) =>
        Array.map([...entries], ([key, entry]) => [String.slice(key, "network:".length), entry] as const);

      const shown = Effect.gen(function* () {
        const entries = yield* storage.list<HostIndex.Entry>({ prefix: "network:" });
        const stored = yield* storage.get<number>("rv");
        // A first read starts the counter at the time: past what a long-poll may hold from records this object lost.
        const resourceVersion = stored ?? (yield* Clock.currentTimeMillis);
        if (stored === undefined) yield* storage.put("rv", resourceVersion);
        const capacity = yield* storage.get<HostIndex.Capacity>("capacity");
        const networks = HostIndex.shownOf(entriesOf(entries));
        return { resourceVersion, networks, ...(capacity === undefined ? {} : { capacity }) } satisfies HostIndex.Networks;
      });

      return {
        /**
         * Asks that `network` grant the host `grant`, or nothing (`undefined`, a revoke): the change's number, for the
         * network to apply it by (`Network.setGrant`) and then this object (`applied`). Until then it is pending, and
         * the host sees the grant as the network had it. `OverCapacity` when the host's grants would add up to more than
         * its capacity, and more than before (`HostIndex.overCapacity`): nothing is asked then. A `free` grant, the API's
         * own of a default host, counts against no capacity (`HostIndex.Entry.free`), and goes in only where the index
         * never held a change of the network (`asked:`), else `Exists`: a free grant never undoes an admin's change.
         * It is `Full` past the volumes the host keeps for free grants (`HostIndex.freeFull`): nothing is asked then.
         */
        intend: (network: string, grant: Wire.Grant | undefined, free?: boolean) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const last = yield* txn.get<number>("seq");
              const seq = HostIndex.nextNumber(last, now);
              const before = yield* txn.get<HostIndex.Entry>(`network:${network}`);
              // A free grant only where the index never held a change of the network: never over an admin's grant or revoke.
              if (free === true && (before !== undefined || (yield* txn.get<boolean>(`asked:${network}`)) !== undefined)) {
                return { _tag: "Exists" } satisfies HostIndex.Intended;
              }
              const asked = HostIndex.intend(before, seq, grant);
              const entry: HostIndex.Entry = free === true && grant !== undefined ? { ...asked, free: true } : asked;
              // Grants the networks do not take yet wait here: not without end.
              if (grant !== undefined && before?.grant === undefined) {
                const waiting = (yield* txn.list<number>({ prefix: "pending:" })).size;
                if (waiting >= HostIndex.maxPending) {
                  return { _tag: "TooManyPending", reason: `${waiting} grants of this host wait for their networks to use it (mk access add uses host:<id>): revoke some first` } satisfies HostIndex.Intended;
                }
              }
              const capacity = yield* txn.get<HostIndex.Capacity>("capacity");
              if (grant !== undefined && capacity !== undefined) {
                const listed = yield* txn.list<HostIndex.Entry>({ prefix: "network:" });
                const entries = entriesOf(listed);
                const full = HostIndex.freeFull(entries, network, entry, capacity);
                if (full !== undefined) return { _tag: "Full", reason: full } satisfies HostIndex.Intended;
                const over = HostIndex.overCapacity(entries, network, entry, capacity);
                if (over !== undefined) return { _tag: "OverCapacity", reason: over } satisfies HostIndex.Intended;
              }
              yield* txn.put({ seq, [`network:${network}`]: entry, [`pending:${network}`]: seq, [`asked:${network}`]: true });
              return { _tag: "Intended", seq } satisfies HostIndex.Intended;
            })
          ).pipe(Effect.orDie),

        /**
         * `network` applied change `seq`: unless a newer one was asked meanwhile, it is no longer pending, and the host
         * sees the grant it set; a long-poll hears it when that changed what the host sees.
         */
        applied: (network: string, seq: number) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const entry = yield* txn.get<HostIndex.Entry>(`network:${network}`);
              const pending = yield* txn.get<number>(`pending:${network}`);
              const result = HostIndex.applied(entry, seq, pending);
              if (result._tag === "Ignored") return false;
              yield* txn.delete(`pending:${network}`);
              if (result.entry === undefined) yield* txn.delete(`network:${network}`);
              else yield* txn.put(`network:${network}`, result.entry);
              if (result.moved) {
                const now = yield* Clock.currentTimeMillis;
                const rv = yield* txn.get<number>("rv");
                yield* txn.put("rv", HostIndex.nextNumber(rv, now));
              }
              return result.moved;
            })
          ).pipe(Effect.orDie, Effect.tap((moved) => (moved ? changed : Effect.void))),

        /**
         * `network` applied change `past`, newer than change `seq` that this object took last for it, as after this
         * object lost its records: `seq` asked again under a number past both, which it answers, while it is still the
         * latest asked and pending; none once a newer change was asked, which the network's answer is about.
         */
        rebase: (network: string, seq: number, past: number) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const last = yield* txn.get<number>("seq");
              const next = HostIndex.nextNumber(Math.max(last ?? 0, past), now);
              const before = yield* txn.get<HostIndex.Entry>(`network:${network}`);
              const pending = yield* txn.get<number>(`pending:${network}`);
              const entry = HostIndex.rebase(before, seq, pending, next);
              if (entry === undefined) return undefined;
              yield* txn.put({ seq: next, [`network:${network}`]: entry, [`pending:${network}`]: next });
              return next;
            })
          ).pipe(Effect.orDie),

        /**
         * Why a free grant `grant` of a network the index holds nothing of would find the host's free grants full
         * (`HostIndex.freeFull`), if it would: what `intend` would answer, asking nothing.
         */
        freeRoom: (network: string, grant: Wire.Grant) =>
          Effect.gen(function* () {
            const capacity = yield* storage.get<HostIndex.Capacity>("capacity");
            const listed = yield* storage.list<HostIndex.Entry>({ prefix: "network:" });
            const entries = entriesOf(listed);
            return HostIndex.freeFull(entries, network, { seq: 0, grant, free: true }, capacity);
          }),

        /**
         * What the host's owner offered, as asked last (`HostIndex.offered`): each network's grant, `pending` while the
         * network has not taken it because it does not use the host, and the networks that hold an entry, which a closed
         * key's sockets are closed in.
         */
        offers: () =>
          Effect.gen(function* () {
            const entries = yield* storage.list<HostIndex.Entry>({ prefix: "network:" });
            const resourceVersion = (yield* storage.get<number>("rv")) ?? 0;
            const capacity = yield* storage.get<HostIndex.Capacity>("capacity");
            return { resourceVersion, networks: HostIndex.offered(entriesOf(entries)), ...(capacity === undefined ? {} : { capacity }) };
          }),

        /** Forgets all this object holds of the host: its key, its code, its index and its capacity. For a deleted host, whose grants were revoked. */
        wipe: () => storage.deleteAll(),

        /** The names of the networks that hold an entry of this host: where its sockets may be open. */
        networkNames: () => Effect.map(storage.list<HostIndex.Entry>({ prefix: "network:" }), (entries) => Array.map(entriesOf(entries), ([network]) => network)),

        /** The host's public key now, if it enrolled one: what the API checks each of its tokens against. */
        publicKey: () => Effect.map(storage.get<{ readonly publicKey: HostsWire.HostKey }>("key"), (key) => key?.publicKey),

        /** The host's key and enrollment, as its record shows them. */
        keys: () =>
          Effect.gen(function* () {
            const key = yield* storage.get<{ readonly publicKey: HostsWire.HostKey; readonly enrolledAt: number }>("key");
            const code = yield* storage.get<{ readonly digest: string; readonly expiresAt: number }>("enroll");
            return { ...(key === undefined ? {} : { key }), ...(code === undefined ? {} : { enrollmentExpiresAt: code.expiresAt }) };
          }),

        /** Keeps the digest of a new enrollment code, which replaces any earlier one: good once, until `expiresAt`. */
        mint: (digest: string, expiresAt: number) => storage.put("enroll", { digest, expiresAt }),

        /**
         * Spends the enrollment code whose digest is `digest` at `now` for `publicKey`, which becomes the host's key (it
         * replaces any earlier one, so a host that lost its key enrolls again with a new code). In one transaction, so
         * two hosts racing for one code never both get it. `Refused` for a code that is wrong, spent, replaced or out.
         */
        redeem: (digest: string, now: number, publicKey: HostsWire.HostKey) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const code = yield* txn.get<{ readonly digest: string; readonly expiresAt: number }>("enroll");
              if (code === undefined || code.digest !== digest || code.expiresAt <= now) return { _tag: "Refused" as const };
              const replaced = (yield* txn.get("key")) !== undefined;
              yield* txn.delete("enroll");
              yield* txn.put("key", { publicKey, enrolledAt: now });
              return { _tag: "Enrolled" as const, replaced };
            })
          ).pipe(Effect.orDie),

        /** Replaces the key `from` by `publicKey`, only while `from` is the key still (a rotation that raced another does not win). */
        rotate: (from: HostsWire.HostKey, publicKey: HostsWire.HostKey, now: number) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const key = yield* txn.get<{ readonly publicKey: HostsWire.HostKey }>("key");
              if (key === undefined || key.publicKey.x !== from.x) return false;
              yield* txn.put("key", { publicKey, enrolledAt: now });
              return true;
            })
          ).pipe(Effect.orDie),

        /** Forgets the host's key and any code, as a revoke or a delete says: its tokens stop at once. Whether it had a key. */
        revokeKey: () =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const key = yield* txn.get("key");
              yield* txn.delete(["key", "enroll"]);
              return key !== undefined;
            })
          ).pipe(Effect.orDie),

        /** The changes asked that no network applied yet, as when a Worker stopped between the two: to apply again. */
        pending: () =>
          Effect.gen(function* () {
            const pending = yield* storage.list<number>({ prefix: "pending:" });
            const changes: Array<HostIndex.Pending> = [];
            for (const [key, seq] of pending) {
              const network = String.slice(key, "pending:".length);
              const entry = yield* storage.get<HostIndex.Entry>(`network:${network}`);
              if (entry === undefined || entry.seq !== seq) continue;
              changes.push({ network, seq, ...(entry.grant === undefined ? {} : { grant: entry.grant }) });
            }
            return changes;
          }),

        /**
         * The networks that grant the host, with their grants, the counter of what the host sees, and its capacity.
         * With `resourceVersion`, once that counter is no longer it, or after `wait` seconds (at most 25). `capacity`
         * is what the host says its grants may add up to, kept for the grants asked after (`intend`).
         */
        networks: (resourceVersion?: number, wait?: number, capacity?: HostIndex.Capacity) =>
          Effect.gen(function* () {
            if (capacity !== undefined) {
              const kept = yield* storage.get<HostIndex.Capacity>("capacity");
              const same = kept !== undefined && kept.maxRunning === capacity.maxRunning && kept.maxMemoryMiB === capacity.maxMemoryMiB &&
                kept.maxVolumeMiB === capacity.maxVolumeMiB && kept.freeVolumeMiB === capacity.freeVolumeMiB;
              const { maxRunning, maxMemoryMiB, maxVolumeMiB, freeVolumeMiB } = capacity;
              if (!same) yield* storage.put("capacity", { maxRunning, maxMemoryMiB, maxVolumeMiB, ...(freeVolumeMiB === undefined ? {} : { freeVolumeMiB }) });
            }
            const until = (yield* Clock.currentTimeMillis) + Math.min(Math.max(wait ?? longestWait, 0), longestWait) * 1000;
            while (true) {
              // Taken before the read, so a change between the read and the wait still wakes it.
              const next = changes.next;
              const answer = yield* shown;
              if (resourceVersion === undefined || answer.resourceVersion !== resourceVersion) return answer;
              const now = yield* Clock.currentTimeMillis;
              if (until <= now) return answer;
              yield* Effect.timeoutOption(Deferred.await(next), until - now);
            }
          }),
      };
    });
  }),
) {}

/** Codes and tokens are random and stored as digests; both on Web Crypto. */
const webCrypto = Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto);
const withWebCrypto = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each Durable Object method and HTTP handler that uses Web Crypto is an entry point of its own.
  Effect.provide(effect, webCrypto);

/** Why a session request is refused, in words for the player. */
type Refused = { readonly _tag: "Refused"; readonly reason: string };
const refused = (reason: string): Refused => ({ _tag: "Refused", reason });

/**
 * Accounts and their sessions (`Accounts.ts` has the rules). One object for everything: logins are rare, and each
 * request a signed-in account makes is one read here. Wakes when codes and sessions run out, to forget them.
 */
export class AccountStore extends Cloudflare.DurableObject<AccountStore>()(
  "Accounts",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the Durable Object API takes an Effect of an Effect.
    return Effect.gen(function* () {
      const database = state.raw.storage;
      const index = yield* Sqlite.reverseIndex(database).pipe(Effect.orDie);
      // The API's own roles (`api:self`) and the owners of hosts (`host:<id>#owner`): written in a transaction of this object, which also keeps the index of who owns which host (`settleHosts`).
      const permissions = yield* Access.open({ database, id: state.id.toString(), owns: (object) => object.type === "api" || object.type === "host", outbox: true, index }).pipe(Effect.orDie);
      // The networks an account owned move into the index, as their own outboxes would deliver them (`Migrate.accounts`).
      yield* Migrate.accounts({
        store: stored(state.storage),
        index: {
          move: (owning) =>
            Effect.asVoid(index.deliver(
              "migration:owns",
              Array.map(owning, ({ account, network }, at): PermissionsTuple.OutboxEntry => ({
                seq: at + 1,
                op: "add",
                tuple: { object: { type: "network", id: network }, relation: "owner", subject: { type: "account", id: account } },
              })),
            ).pipe(Effect.orDie)),
        },
      });
      const storage = state.storage;

      /** Wakes the object by `at`, unless it wakes sooner already. */
      const wakeBy = Effect.fn(function* (at: number) {
        const alarm = yield* storage.getAlarm();
        if (alarm === null || alarm > at) yield* storage.setAlarm(at);
      });

      /** Stores a session and the indexes from its tokens' digests to it. */
      const keep = Effect.fn(function* (session: Accounts.Stored) {
        yield* storage.put(`session:${session.id}`, session);
        yield* storage.put(`access:${session.access}`, session.id);
        yield* storage.put(`refresh:${session.refresh}`, session.id);
        yield* wakeBy(session.refreshExpiresAt);
      });

      /** Ends a session: it and every token of it stop working. */
      const revoke = Effect.fn(function* (id: string) {
        const session = yield* storage.get<Accounts.Stored>(`session:${id}`);
        if (session === undefined) return;
        yield* storage.delete(`session:${id}`);
        yield* storage.delete(`access:${session.access}`);
        yield* storage.delete(`refresh:${session.refresh}`);
        for (const used of session.rotated) yield* storage.delete(`rotated:${used}`);
      });

      /** The names of the networks `player` owns, at most `limit`, from the reverse index of the owners' roles. */
      const ownedBy = (player: string, limit: number) =>
        Effect.map(
          index.lookup({ subject: { type: "account", id: player }, objectType: "network", relation: "owner", limit }).pipe(Effect.orDie),
          Array.map((entry) => entry.object.id),
        );

      /**
       * Hands the outbox of the owners of hosts to the index that lists by account (`Access.indexed`), as the networks'
       * outboxes reach it, here in the same object: each batch delivered, then forgotten. A stop between leaves entries
       * pending, which the next call delivers again (the index skips what it has). The API's own roles are no one's to list.
       */
      const settleHosts = Effect.gen(function* () {
        for (;;) {
          const entries = yield* permissions.shard.outbox.pending(PermissionsOutbox.defaultBatch);
          const last = Array.last(entries);
          if (Option.isNone(last)) return;
          const listed = Access.indexed(entries);
          if (listed.length > 0) yield* index.deliver(permissions.shard.outbox.source, listed);
          yield* permissions.shard.outbox.ack(last.value.seq);
        }
      }).pipe(Effect.orDie);

      /** The account that owns the host, if one does: `account:<uuid>`. */
      const ownerOfHost = (host: string) =>
        Effect.map(Access.read(permissions, Access.hostScope(host)).pipe(Effect.orDie), (held) =>
          Array.findFirst(Access.grantsOf(Access.hostScope(host), held), (grant) => grant.role === "owner").pipe(Option.map((grant) => grant.subject), Option.getOrUndefined));

      /**
       * Decides and writes in one transaction of this object: `decide` reads what it needs (the claim, the owner, the
       * account's hosts) and says what to write of the host's owner, so no read is older than the write it decides.
       */
      const hostTransaction = <A>(host: string, decide: Effect.Effect<{ readonly result: A; readonly change: Access.Change }, never, RuntimeContext>) =>
        storage.transaction(() =>
          Effect.gen(function* () {
            const { result, change } = yield* decide;
            if (change.adds.length > 0 || change.removes.length > 0) yield* Access.write(permissions, Access.hostScope(host), change).pipe(Effect.orDie);
            return result;
          })
        ).pipe(
          Effect.orDie,
          Effect.tapCause(() => permissions.shard.invalidate),
          Effect.tap(() => settleHosts),
        );

      return {
        /**
         * Makes the host `host` (`hostclaim:<id>`), owned by `owner` (`account:<uuid>`) or, without one, by nobody: the API's
         * admins manage it, as for hosts an operator of the deployment makes. `Exists` with who owns it when it is made
         * already; `Limit` for an account that owns `HostsWire.maxHostsPerAccount` already. The claim, the owner and the
         * account's hosts are read and written in one transaction, so no two accounts ever own an id and no account passes
         * the limit. An ownerless host gets an owner only when `adopt` asks for it (an admin naming the owner, `Adopted`);
         * a claim of anyone else finds it `Exists`. A deleted id stays its last owner's (`Retired` for anyone else): the
         * networks that used it named that host, and none of them follows its id to someone else.
         */
        hostClaim: (host: string, owner: string | undefined, now: number, adopt: boolean) =>
          hostTransaction(host, Effect.gen(function* () {
            const claim = yield* storage.get<HostClaim>(`hostclaim:${host}`);
            if (claim?.deleted !== undefined && claim.deleted.owner !== owner) return claimed({ _tag: "Retired" });
            if (claim !== undefined && claim.deleted === undefined) {
              const current = yield* ownerOfHost(host);
              if (current === undefined && owner !== undefined && adopt) {
                return claimed({ _tag: "Adopted", createdAt: claim.createdAt }, { adds: [{ role: "owner", subject: owner }], removes: [] });
              }
              return claimed({ _tag: "Exists", createdAt: claim.createdAt, ...(current === undefined ? {} : { owner: current }) });
            }
            if (owner !== undefined) {
              yield* settleHosts;
              const owned = yield* index.lookup({ subject: { type: "account", id: String.slice(owner, "account:".length) }, objectType: "host", relation: "owner", limit: HostsWire.maxHostsPerAccount }).pipe(Effect.orDie);
              if (owned.length >= HostsWire.maxHostsPerAccount) return claimed({ _tag: "Limit", max: HostsWire.maxHostsPerAccount });
            }
            yield* storage.put(`hostclaim:${host}`, { createdAt: now });
            return claimed({ _tag: "Created", createdAt: now, ...(owner === undefined ? {} : { owner }) }, { adds: owner === undefined ? [] : [{ role: "owner", subject: owner }], removes: [] });
          })),

        /** The host's claim: when it was made and who owns it, or none for an id nobody made. */
        hostGet: (host: string) =>
          Effect.gen(function* () {
            const claim = yield* storage.get<HostClaim>(`hostclaim:${host}`);
            if (claim === undefined || claim.deleted !== undefined) return undefined;
            const owner = yield* ownerOfHost(host);
            return { createdAt: claim.createdAt, ...(owner === undefined ? {} : { owner }) };
          }),

        /** Whether `who` owns the host (the engine's check). */
        hostAuthorize: (host: string, who: Access.Who) => Access.can(permissions, { scope: Access.hostScope(host), roles: ["owner"], who }).pipe(Effect.orDie),

        /**
         * Takes the host's owner back and keeps its id as deleted, in one write: only its last owner (or, for a host
         * nobody owned, an admin) makes it again. Whether it was made.
         */
        hostRelease: (host: string) =>
          hostTransaction(host, Effect.gen(function* () {
              const claim = yield* storage.get<HostClaim>(`hostclaim:${host}`);
              if (claim === undefined || claim.deleted !== undefined) return { result: false, change: { adds: [], removes: [] } };
              const owner = yield* ownerOfHost(host);
              const now = yield* Clock.currentTimeMillis;
              yield* storage.put(`hostclaim:${host}`, { createdAt: claim.createdAt, deleted: { at: now, ...(owner === undefined ? {} : { owner }) } } satisfies HostClaim);
              return { result: true, change: { adds: [], removes: owner === undefined ? [] : [{ role: "owner" as const, subject: owner }] } };
            })),

        /** Forgets the id of a deleted host (its tombstone), so anyone may make a host of it: an admin's choice. */
        hostForget: (host: string) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const claim = yield* txn.get<HostClaim>(`hostclaim:${host}`);
              if (claim?.deleted === undefined) return false;
              yield* txn.delete(`hostclaim:${host}`);
              return true;
            })
          ).pipe(Effect.orDie),

        /** The networks that use the host `host` (`uses`), from the index: what may hold a socket of it. */
        usersOfHost: (host: string) =>
          Effect.gen(function* () {
            const used = yield* index.lookup({ subject: { type: "host", id: host }, objectType: "network", relation: "uses", limit: 1000 }).pipe(Effect.orDie);
            return Array.map(used, (entry) => entry.object.id);
          }),

        /** The hosts `player` owns, at most `limit`, from the index of the owners' roles. */
        hostsOf: (player: string, limit: number) =>
          Effect.gen(function* () {
            yield* settleHosts;
            const owned = yield* index.lookup({ subject: { type: "account", id: player }, objectType: "host", relation: "owner", limit }).pipe(Effect.orDie);
            const names = Array.map(owned, (entry) => entry.object.id);
            return yield* Effect.forEach(names, (host) => Effect.map(storage.get<{ readonly createdAt: number }>(`hostclaim:${host}`), (claim) => ({ host, createdAt: claim?.createdAt ?? 0 })), { concurrency: 1 });
          }),

        /** A one-time code for a player a login server vouches for; their name is updated with it. */
        login: (player: Player) =>
          Effect.gen(function* () {
            const code = yield* Accounts.newCode;
            const now = yield* Clock.currentTimeMillis;
            const expiresAt = now + Accounts.codeLifetime;
            const digest = yield* Accounts.digest(Accounts.normalizeCode(code));
            yield* storage.put(`code:${digest}`, { account: player, expiresAt });
            const known = yield* storage.get<{ readonly createdAt: number }>(`account:${player.id}`);
            yield* storage.put(`account:${player.id}`, { ...player, createdAt: known?.createdAt ?? now });
            // The name the account is found by (`byName`); a name it had before stays, and answers only while it is still its name.
            yield* storage.put(`name:${String.toLowerCase(player.name)}`, player.id);
            yield* wakeBy(expiresAt);
            return { code, expiresAt };
          }).pipe(withWebCrypto),

        /** Redeems a code, once, for a session on `device`. */
        start: (code: string, device: string) =>
          Effect.gen(function* () {
            const digest = yield* Accounts.digest(Accounts.normalizeCode(code));
            const key = `code:${digest}`;
            const pending = yield* storage.get<{ readonly account: Player; readonly expiresAt: number }>(key);
            const now = yield* Clock.currentTimeMillis;
            if (pending === undefined || pending.expiresAt < now) {
              return refused("This login code is unknown or ran out. Join the hub again for a new one");
            }
            yield* storage.delete(key);
            const { stored, given } = yield* Accounts.start(pending.account, device, now);
            yield* keep(stored);
            // The account is linked to the player from now on: their login server may show them their networks.
            yield* storage.put(`linked:${pending.account.id}`, now);
            return { _tag: "Started" as const, session: given };
          }).pipe(withWebCrypto),

        /** The next token pair. A refresh token used a second time ends its session: someone else has it. */
        refresh: (token: string) =>
          Effect.gen(function* () {
            const digest = yield* Accounts.digest(token);
            const id = yield* storage.get<string>(`refresh:${digest}`);
            if (id === undefined) {
              const reused = yield* storage.get<string>(`rotated:${digest}`);
              if (reused === undefined) return refused("Not a refresh token of a current session. Log in again");
              yield* revoke(reused);
              return refused("This refresh token was used before, so its session ended. Log in again");
            }
            const session = yield* storage.get<Accounts.Stored>(`session:${id}`);
            const now = yield* Clock.currentTimeMillis;
            if (session === undefined || !Accounts.refreshable(session, now)) {
              yield* revoke(id);
              return refused("The session ran out. Log in again");
            }
            const { stored, given } = yield* Accounts.rotate(session, now);
            yield* storage.delete(`access:${session.access}`);
            yield* storage.delete(`refresh:${session.refresh}`);
            yield* storage.put(`rotated:${session.refresh}`, id);
            for (const forgotten of Array.filter(session.rotated, (used) => !stored.rotated.includes(used))) yield* storage.delete(`rotated:${forgotten}`);
            yield* keep(stored);
            return { _tag: "Started" as const, session: given };
          }).pipe(withWebCrypto),

        /** The account and session of an access token that still works. */
        authenticate: (token: string) =>
          Effect.gen(function* () {
            const digest = yield* Accounts.digest(token);
            const id = yield* storage.get<string>(`access:${digest}`);
            const session = id === undefined ? undefined : yield* storage.get<Accounts.Stored>(`session:${id}`);
            const now = yield* Clock.currentTimeMillis;
            if (session === undefined || !Accounts.accessible(session, now)) return undefined;
            return { player: session.account, session: session.id };
          }).pipe(withWebCrypto),

        logout: (id: string) => revoke(id),

        /** The networks `player` owns, by name: the reverse index of the networks' owner roles. */
        owned: (player: string) => ownedBy(player, Roles.maxGrants),

        /**
         * What a login server may show `player`: whether they linked their account (redeemed a login code, or own a
         * network), and the first `limit` networks they own by name, `truncated` when they own more. New: the Worker
         * calls it one deploy later (`apps/platform/api/AGENTS.md`).
         */
        linkedTo: (player: string, limit: number) =>
          Effect.gen(function* () {
            // Listed in the order of their names; one more says whether there are more.
            const owned = yield* ownedBy(player, limit + 1);
            const linked = owned.length > 0 || (yield* storage.get<number>(`linked:${player}`)) !== undefined;
            return { linked, networks: Array.take(owned, limit), truncated: owned.length > limit };
          }),

        /** Whether an account of this id logged in once (`login`): a role goes to known accounts only. New: the Worker calls it one deploy later. */
        known: (id: string) => Effect.map(storage.get(`account:${id}`), (found) => found !== undefined),

        /** The account of a Minecraft name, as it was last used by an account that logged in (`login`). New: the Worker calls it one deploy later. */
        byName: (name: string) =>
          Effect.gen(function* () {
            const id = yield* storage.get<string>(`name:${String.toLowerCase(name)}`);
            const account = id === undefined ? undefined : yield* storage.get<Player>(`account:${id}`);
            // A name an account gave up (`login` stores the new one) answers no more.
            return account !== undefined && String.toLowerCase(account.name) === String.toLowerCase(name) ? { id: account.id, name: account.name } : undefined;
          }),

        /** Delivers changes of the networks' owners to the index (`Outbox`): idempotent, the index skips what it has. New: the Worker calls it one deploy later. */
        deliver: (source: string, entries: ReadonlyArray<PermissionsTuple.OutboxEntry>) => index.deliver(source, entries).pipe(Effect.orDie),

        /** The API's roles (`api:self`), sorted. New: the Worker calls it one deploy later. */
        apiAccess: () => Effect.map(Access.read(permissions, Access.apiScope).pipe(Effect.orDie), (held) => Access.grantsOf(Access.apiScope, held)),

        /** Whether `who` has one of `roles` on the API: the engine's check. New: the Worker calls it one deploy later. */
        apiAuthorize: (roles: ReadonlyArray<Roles.Role>, who: Access.Who) => Access.can(permissions, { scope: Access.apiScope, roles, who }).pipe(Effect.orDie),

        /**
         * Gives and takes back the API's roles in one transaction, planned as a network's are (`Access.plan`): `BadRequest`
         * for a role or subject the API does not take or an OIDC rule that is not there. New: the Worker calls it one
         * deploy later.
         */
        apiChange: (asked: Access.Change) =>
          storage.transaction(() =>
            Effect.gen(function* () {
              const held = yield* Access.read(permissions, Access.apiScope);
              const planned = Access.plan(Access.apiScope, Access.grantsOf(Access.apiScope, held), asked);
              if (planned._tag !== "Plan") return planned;
              const known = new Set(Array.map([...(yield* storage.list({ prefix: "oidc:" })).keys()], (key) => String.slice(key, "oidc:".length)));
              const missing = Array.findFirst(planned.adds, (grant) => String.startsWith(grant.subject, "oidc:") && !known.has(String.slice(grant.subject, "oidc:".length)));
              if (Option.isSome(missing)) return { _tag: "BadRequest" as const, reason: `The API has no OIDC rule ${String.slice(missing.value.subject, "oidc:".length)}: make it first (mk oidc set)` };
              yield* Access.write(permissions, Access.apiScope, { adds: planned.adds, removes: planned.removes });
              return { _tag: "Changed" as const, added: planned.adds, removed: planned.removes };
            }).pipe(Effect.orDie)
          ).pipe(
            Effect.orDie,
            Effect.tapCause(() => permissions.shard.invalidate),
          ),

        /** The API's OIDC rules. New: the Worker calls it one deploy later. */
        apiRules: () =>
          Effect.map(storage.list<Roles.OidcRule>({ prefix: "oidc:" }), (stored) => Array.map([...stored], ([key, rule]) => ({ id: String.slice(key, "oidc:".length), rule }))),

        apiRule: (id: string) => storage.get<Roles.OidcRule>(`oidc:${id}`),

        /** Makes or replaces an API OIDC rule; `Full` at `Roles.maxOidcRules`. New: the Worker calls it one deploy later. */
        apiSetRule: (id: string, rule: Roles.OidcRule) =>
          Effect.gen(function* () {
            const before = yield* storage.get(`oidc:${id}`);
            if (before === undefined && (yield* storage.list({ prefix: "oidc:", limit: Roles.maxOidcRules })).size >= Roles.maxOidcRules) {
              return { _tag: "Full" as const, max: Roles.maxOidcRules };
            }
            yield* storage.put(`oidc:${id}`, rule);
            return { _tag: "Set" as const };
          }),

        /** Takes an API OIDC rule back with every role that names it, in one transaction. Whether there was anything of it. New: the Worker calls it one deploy later. */
        apiRemoveRule: (id: string) =>
          storage.transaction(() =>
            Effect.gen(function* () {
              const subject = `oidc:${id}`;
              const all = yield* Access.read(permissions, Access.apiScope);
              const held = Array.filter(Access.grantsOf(Access.apiScope, all), (grant) => grant.subject === subject);
              const had = (yield* storage.get(`oidc:${id}`)) !== undefined;
              if (!had && held.length === 0) return false;
              yield* storage.delete(`oidc:${id}`);
              yield* Access.write(permissions, Access.apiScope, { adds: [], removes: held });
              return true;
            }).pipe(Effect.orDie)
          ).pipe(
            Effect.orDie,
            Effect.tapCause(() => permissions.shard.invalidate),
          ),

        /**
         * Takes one of the `limit` networks of `player` that the API grants its default host on its own, for `network`:
         * `Pending` until the grant is given (`hosted`), as a Worker that stopped between leaves it, `Granted` once
         * it was, which the API never gives again, so a revoke stays; `Limit` when `player` has `limit` already.
         */
        hostFor: (player: string, network: string, limit: number) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const key = `hosted:${player}:${network}`;
              const known = yield* txn.get<"Pending" | "Granted">(key);
              if (known !== undefined) return known;
              const taken = yield* txn.list({ prefix: `hosted:${player}:` });
              if (taken.size >= limit) return "Limit" as const;
              yield* txn.put(key, "Pending");
              return "Pending" as const;
            })
          ).pipe(Effect.orDie),

        /**
         * Whether `player` still has a network for the default host's free grant, of `limit`, `network` being one:
         * what `hostFor` would answer `Pending` for, taking nothing.
         */
        freeLeft: (player: string, network: string, limit: number) =>
          Effect.gen(function* () {
            const known = yield* storage.get<"Pending" | "Granted">(`hosted:${player}:${network}`);
            if (known !== undefined) return known === "Pending";
            const taken = yield* storage.list({ prefix: `hosted:${player}:` });
            return taken.size < limit;
          }),

        /** The API granted its default host `network` of `player` (`hostFor`). */
        hosted: (player: string, network: string) => storage.put(`hosted:${player}:${network}`, "Granted"),

        /**
         * The API did not grant its default host `network` of `player` after all, as where an admin changed its grant
         * there before: a `Pending` claim (`hostFor`) is let go, so the account has its free network for another.
         */
        release: (player: string, network: string) =>
          storage.transaction((txn) =>
            Effect.gen(function* () {
              const key = `hosted:${player}:${network}`;
              if ((yield* txn.get<"Pending" | "Granted">(key)) === "Pending") yield* txn.delete(key);
            })
          ).pipe(Effect.orDie),

        /** Forgets the codes and sessions that ran out, and wakes again for the next. */
        alarm: () =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const later: number[] = [];
            for (const [key, code] of yield* storage.list<{ readonly expiresAt: number }>({ prefix: "code:" })) {
              if (code.expiresAt <= now) yield* storage.delete(key);
              else later.push(code.expiresAt);
            }
            // Who logged in before links were noted (`start`) has a session: linked, once.
            const backfilled = (yield* storage.get<boolean>("backfilled:linked")) === true;
            for (const session of (yield* storage.list<Accounts.Stored>({ prefix: "session:" })).values()) {
              if (!backfilled) yield* storage.put(`linked:${session.account.id}`, session.createdAt);
              if (!Accounts.refreshable(session, now)) yield* revoke(session.id);
              else later.push(session.refreshExpiresAt);
            }
            if (!backfilled) yield* storage.put("backfilled:linked", true);
            const next = Accounts.nextExpiry(later);
            if (next !== undefined) yield* storage.setAlarm(next);
          }),
      };
    });
  }),
) {}

const hex = (text: string) => Uint8Array.from(Option.getOrElse(String.match(text, /../g), () => []), (pair) => Number.parseInt(pair, 16));

/** The instance id of a request whose proof headers check out: a fresh signature by that key. */
const instanceOf = Effect.fn(function* (request: HttpServerRequest.HttpServerRequest) {
  const id = request.headers[proofHeaders.id] ?? "";
  const at = Number(request.headers[proofHeaders.at]);
  const signature = request.headers[proofHeaders.signature] ?? "";
  const now = yield* Clock.currentTimeMillis;
  if (!/^[0-9a-f]{64}$/.test(id) || !/^[0-9a-f]{128}$/.test(signature) || !(Math.abs(now - at) < 60_000)) return undefined;
  // A key or signature Web Crypto refuses verifies nothing.
  const valid = yield* Effect.tryPromise({ try: () => crypto.subtle.importKey("raw", hex(id), { name: "Ed25519" }, false, ["verify"]), catch: () => "unverifiable" as const }).pipe(
    Effect.flatMap((key) =>
      Effect.tryPromise({
        try: () => crypto.subtle.verify({ name: "Ed25519" }, key, hex(signature), new TextEncoder().encode(proof(id, at))),
        catch: () => "unverifiable" as const,
      })),
    Effect.orElseSucceed(() => false),
  );
  return valid ? id : undefined;
});

const unsigned = "Sign the request with the instance key";

/** The id of the instance that signed the current request, or the 401 that refuses it. */
const signer = Effect.flatMap(HttpServerRequest.HttpServerRequest, instanceOf).pipe(
  Effect.filterOrFail((id) => id !== undefined, () => Unauthorized.make({ reason: unsigned })),
);

/**
 * A Durable Object call from middleware. Middleware runs in the request, where the Worker's
 * `RuntimeContext` is, but its type may only ask for what the router provides.
 */
const inRuntime = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) =>
  Effect.flatMap(
    Effect.serviceOption(RuntimeContext),
    Option.match({
      onNone: () => Effect.die("A Durable Object called outside a request"),
      onSome: (context) => Effect.provideService(effect, RuntimeContext, context),
    }),
  );

const text = (status: number, body: string) => HttpServerResponse.text(body, { status });

/** The Worker serves no files; `HttpApiBuilder` asks for a platform all the same. */
const platform = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: { algorithms: new Set<HttpPlatform.CompressionAlgorithm>(), compressResponse: (response) => Effect.succeed(response) },
  fileResponse: () => Effect.die("The API serves no files"),
  fileWebResponse: () => Effect.die("The API serves no files"),
});

/**
 * Writes what failed to the Worker's log when the API answers 500, a defect or an error no endpoint declares, as a
 * storage call that failed: the response says nothing, and Alchemy's own line after it names only the error schema
 * that did not match (`HTTP handler failed SchemaError: Expected …`). Locally the log is `logs/api-<port>.log` of the
 * API `mk` runs. A refusal an endpoint declares is an answer, marked `ErrorReporter.ignore`, and never reported.
 */
const serverErrors = ErrorReporter.make(({ error, fiber }) => {
  const request = Context.getOption(fiber.context, HttpServerRequest.HttpServerRequest);
  const what = Option.match(request, { onNone: () => "a request", onSome: ({ method, url }) => `${method} ${String.split(url, "?")[0] ?? url}` });
  // oxlint-disable-next-line effecttsgo/global-console -- an ErrorReporter reports synchronously, outside any Effect; the Worker's console is its log.
  console.error(`500 for ${what}: ${error.stack ?? error.message}`);
});

/**
 * What the Worker's init reads with `Config` from its deployment's configuration, as `env` of the Worker itself. Alchemy
 * (beta.88) compares a Worker's `env` only as declared in its props: what its init reads becomes `env` too, but after the
 * props were compared, so a change of it alone (`MINEKUBE_DEFAULT_HOST` gone) planned no update and never reached the
 * Worker (https://github.com/alchemy-run/alchemy/issues/1850). Declared here, a change of any of them is an update.
 * Secrets, as the init's reads were. A workaround: it goes once Alchemy compares the init's `env`. A test holds it to
 * what the init reads (`test/Config.test.ts`).
 */
export const deployedConfig = [
  "MINEKUBE_OPERATORS",
  "MINEKUBE_NETWORK_DOMAIN",
  "MINEKUBE_LOGIN_HUB",
  "MINEKUBE_DEFAULT_HOST",
  "MINEKUBE_API_THROTTLE_NAMESPACE",
  "MINEKUBE_API_LOGIN_THROTTLE_NAMESPACE",
  "MINEKUBE_API_FAULTS",
] as const;

/**
 * The Minekube API: `MinekubeApi` (`packages/platform/network/src/MinekubeApi.ts`) and, next to it, `GET /v1/connect`, an
 * instance's control channel, a WebSocket the Worker hands to the instance's `Network` (or, without one,
 * the `Directory`).
 */
export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  Effect.gen(function* () {
    // Locally on a fixed port for `mk`, the relay and connectors, without a domain and workers.dev.
    // `infra/network.run.ts` deploys it at api.minekube.com, or api.staging.minekube.com for staging.
    const domain = yield* Config.option(Config.String("MINEKUBE_API_DOMAIN"));
    // Another port for a second API on one machine: `mk api --port`.
    const port = yield* Config.Int("MINEKUBE_API_PORT").pipe(Config.withDefault(4776));
    // Deployed, it answers relays, instances and everyone on the internet; the account makes Workers private
    // to the team by default, so Access lets everyone through here. The API checks every caller itself. The
    // application is the one staging had while the API was called the registry, kept rather than replaced: a
    // second application for the same Worker is refused while the first exists.
    const deployed = Option.isSome(domain)
      ? {
        domain: domain.value,
        access: yield* Cloudflare.Access.Application("ApiAccess", {
          type: "self_hosted",
          policies: [{ decision: "bypass", include: ["everyone"] }],
        }).pipe(renamedFrom({ fqn: "Registry/Access" })),
      }
      : {};
    const configured = yield* Config.all(Record.fromIterableWith(deployedConfig, (name) => [name, Config.option(Config.Redacted(name))]));
    return { main: import.meta.url, workersDev: false, dev: { port, strictPort: true }, env: Record.getSomes(configured), ...deployed };
  }),
  Effect.gen(function* () {
    const directories = yield* Directory;
    // One directory for everything; a stub per request, as the namespace exists only at runtime.
    const directory = () => directories.getByName("directory");
    const networks = yield* Network;
    // Each host's index of the networks that grant it (`HostIndex.ts`).
    const hostIndexes = yield* Hosts;
    const bundles = yield* Cloudflare.R2.ReadWriteBucket(BundleBucket);
    // Requests to the instance endpoints per caller (`throttled`); locally too, as workerd runs the binding. Workers of
    // one account that name the same namespace share its counters, so each deployment of the API names its own.
    const throttleNamespace = yield* Config.Int("MINEKUBE_API_THROTTLE_NAMESPACE").pipe(Config.withDefault(4776));
    const throttle = yield* Cloudflare.RateLimit("InstanceRequests", { namespaceId: throttleNamespace, simple: { limit: throttleLimit, period: throttlePeriod } });
    // And a login server's requests for players' networks in all, each its own count per player (`throttled`).
    const loginThrottleNamespace = yield* Config.Int("MINEKUBE_API_LOGIN_THROTTLE_NAMESPACE").pipe(Config.withDefault(4778));
    const loginThrottle = yield* Cloudflare.RateLimit("LoginRequests", {
      namespaceId: loginThrottleNamespace,
      simple: { limit: loginThrottleLimit, period: throttlePeriod },
    });
    const accountStores = yield* AccountStore;
    const accounts = () => accountStores.getByName("accounts");
    // Who runs relays and manages networks: issuers of short-lived tokens, never a static one. Without any, only
    // instances and the issuer routes answer.
    const operators = yield* Config.schema(Schema.fromJsonString(Operators), "MINEKUBE_OPERATORS").pipe(Config.withDefault([]));
    const domain = yield* Config.String("MINEKUBE_NETWORK_DOMAIN").pipe(Config.withDefault("localhost"));
    // Where players get a login code, such as Minekube's hub; an API without login servers names none.
    const loginHub = yield* Config.option(Config.String("MINEKUBE_LOGIN_HUB"));

    // Joining and leaving networks, one object per step (`Joins.ts`).
    const { settled, release, enter, ahead, confirm } = Joins.make({ directory, network: (network) => networks.getByName(network) });

    // Granting and revoking hosts, one object per step (`HostIndex.ts`).
    const grants = HostIndex.make({
      index: (host) => {
        const index = hostIndexes.getByName(host);
        return {
          intend: (network, grant, free) => index.intend(network, grant, free),
          applied: (network, seq) => index.applied(network, seq),
          rebase: (network, seq, past) => index.rebase(network, seq, past),
          pending: Effect.suspend(() => index.pending()),
        };
      },
      network: (name) => ({ setGrant: (host, grant, seq) => networks.getByName(name).setGrant(host, grant, seq) }),
    });
    // The host the API grants each network of an account on its own, with its free grant, for at most `perAccount`
    // networks of one account: Minekube's Cloud Games for Minekube's API. An API without one grants nothing on its own.
    const defaultHost = yield* Config.option(Config.schema(Schema.fromJsonString(DefaultHost), "MINEKUBE_DEFAULT_HOST"));

    /** The network uses `host`, as the default host serves it (`network#uses@host`): written idempotently, so the API's free grant finds both halves. Whether it does. */
    const usesHost = (network: string, host: string) =>
      Effect.map(networks.getByName(network).change(network, { adds: [{ role: "uses", subject: `host:${host}` }], removes: [] }), (changed) => changed._tag === "Changed");

    /**
     * Grants the default host `network` of `player` with its free grant, as one of the account's `perAccount`, through
     * the same steps as an admin's grant: `Hosted` when the network may have the host now, `Full` while the host's free
     * networks hold all it keeps for them (the claim stays, so a later call gives it), `None` else. Once given, never
     * again: an admin's revoke or change of it stays, as the index takes a free grant only for a network it never held
     * a change of (`Exists`), `Hosted` there only while that change is a grant, and else the account's claim is let
     * go, for another of its networks. A Worker that stops between the account and the grant leaves it to the next call, which
     * gives it then, or applies what the index holds pending.
     */
    const hostByDefault = (player: string, network: string) =>
      Effect.gen(function* () {
        const none = { _tag: "None" } as const;
        if (Option.isNone(defaultHost)) return none;
        const { host, grant, perAccount } = defaultHost.value;
        const claim = yield* accounts().hostFor(player, network, perAccount);
        if (claim !== "Pending") return none;
        // The account asked for instances, so its network uses the host: its half of the grant, which the API writes for it.
        if (!(yield* usesHost(network, host))) return none;
        const set = yield* grants.set(host, network, grant, { free: true });
        if (set._tag === "Full") return { _tag: "Full", reason: set.reason } as const;
        if (set._tag === "Exists") {
          // What an admin changed there stays: hosted only where it is a grant now; after a revoke, the account keeps
          // its free network for another.
          yield* grants.settle(host);
          const hosts = yield* networks.getByName(network).hosts();
          if (!Array.some(hosts, (granted) => granted.host === host && granted.uses && granted.grant !== undefined)) {
            yield* accounts().release(player, network);
            return none;
          }
        }
        yield* accounts().hosted(player, network);
        return set._tag === "Applied" || set._tag === "Done" || set._tag === "Exists" ? ({ _tag: "Hosted" } as const) : none;
      });

    /**
     * Grants the default host `network`, which no account owns, with its grant, once, when the API's default host says
     * `unowned`: as `hostByDefault` does for an account's network, through the same steps, with the same refusal of a
     * grant after any change an admin made (`Exists`), so a revoke stays.
     */
    const hostUnowned = (network: string) =>
      Effect.gen(function* () {
        const none = { _tag: "None" } as const;
        if (Option.isNone(defaultHost) || defaultHost.value.unowned !== true) return none;
        const { host, grant } = defaultHost.value;
        // The network is an admin's own, which the API's default host serves without being asked: it uses it, too.
        if (!(yield* usesHost(network, host))) return none;
        const set = yield* grants.set(host, network, grant, { free: true });
        if (set._tag === "Exists") {
          yield* grants.settle(host);
          const granted = yield* networks.getByName(network).hosts();
          return Array.some(granted, (other) => other.host === host && other.uses && other.grant !== undefined) ? ({ _tag: "Hosted" } as const) : none;
        }
        return set._tag === "Applied" || set._tag === "Done" ? ({ _tag: "Hosted" } as const) : none;
      });

    /** Why `network` gets no free host while the default host's free networks hold all it keeps for them. */
    const fullReason = (network: string, reason: string) =>
      `Free hosting is full right now (${reason}): ${network} gets a host once a free network leaves. Try again later, or an admin grants one (mk hosts grant)`;

    /**
     * Whether a new network of `player` would get the default host for free with its first instance, as `hostByDefault`
     * would give it, asking nothing, with the reason in words: `free` with room there now, `full` without, `taken`
     * when the account's free networks are others; none without a default host.
     */
    const freeHosting = (player: string, network: string) =>
      Effect.gen(function* () {
        if (Option.isNone(defaultHost)) return undefined;
        const { host, grant, perAccount } = defaultHost.value;
        if (!(yield* accounts().freeLeft(player, network, perAccount))) {
          const covers = perAccount === 1 ? "one network per account, and another of yours has it" : `${perAccount} networks per account, and others of yours have them`;
          return { state: "taken", reason: `${network} has no free host: free hosting covers ${covers}. An admin grants it a host (mk hosts grant)` } as const;
        }
        const full = yield* hostIndexes.getByName(host).freeRoom(network, grant);
        if (full !== undefined) return { state: "full", reason: fullReason(network, full) } as const;
        const after = grant.sleepAfterSeconds;
        const sleeps = after === undefined ? "" : ` Its servers stop once no player has been on them for ${after % 60 === 0 ? `${after / 60} minutes` : `${after} s`}, and a join starts them again.`;
        return { state: "free", reason: `${network} gets free hosting with its first instance (mk deploy).${sleeps}` } as const;
      });

    // Faults for tests of the grant's steps (`HostIndex.Fault`), by the request's `minekube-fault`: only an API run
    // with MINEKUBE_API_FAULTS set reads it, as mk's tests run one. A deployed API never does.
    const faults = yield* Config.Boolean("MINEKUBE_API_FAULTS").pipe(Config.withDefault(false));
    const faultOf = Effect.map(HttpServerRequest.HttpServerRequest, (request): HostIndex.Fault | undefined => {
      if (!faults) return undefined;
      switch (request.headers["minekube-fault"]) {
        case "stop-after-intend":
          return { at: "intended", effect: Effect.die("a fault: the Worker stops after the index took the change") };
        case "stop-after-set":
          return { at: "set", effect: Effect.die("a fault: the Worker stops after the network applied the change") };
        case "pause-after-intend":
          return { at: "intended", effect: Effect.sleep("1 second") };
        default:
          return undefined;
      }
    });

    /** Why `enter` did not put the key into `network`, for a refusal. */
    const notEntered = (network: string, result: { readonly _tag: "NoRule" | "Spent" | "Stale" | "Fenced" }) =>
      Forbidden.make({
        reason: result._tag === "NoRule"
          ? `Not let into ${network}: the rule that let it in was just removed`
          : result._tag === "Spent"
          ? `Not let into ${network}: the invite is unknown, used or ran out`
          : result._tag === "Fenced"
          ? `Not let into ${network}: the token is for another generation of its instance or another server holds it, or this server is a managed instance's, which joins with its own token only`
          : `Not let into ${network}: another join of this server came at the same time; try again`,
      });

    /** Lets a request through if an operator with `role` covers its bearer token. */
    const operator = (role: Operator["role"], refusal: string) => {
      const rules = Array.filter(operators, (operator) => operator.role === role);
      return <A, E, R>(httpEffect: Effect.Effect<A, E, R>, { credential }: { readonly credential: Redacted.Redacted<string> }) =>
        Identity.trusted(Redacted.value(credential), rules).pipe(
          Effect.mapError(({ reason }) => Unauthorized.make({ reason: `${refusal}: ${reason}` })),
          Effect.andThen(httpEffect),
        );
    };

    /** The instance `id`, whose signature checked out, as a member of the network it is in, or why it is none. */
    const memberOf = Effect.fn(function* (id: string) {
      const { network, epoch, leaving, relays } = yield* inRuntime(directory().locate(id));
      if (leaving.length > 0) yield* inRuntime(settled(id, leaving));
      if (network === undefined) return yield* Forbidden.make({ reason: "This instance belongs to no network yet" });
      // The network decides: the directory may point the key there by an admission it let go meanwhile.
      if (!(yield* inRuntime(networks.getByName(network).member(id, epoch)))) {
        return yield* Forbidden.make({ reason: `This instance is no longer in ${network}` });
      }
      return { id, network, relays };
    });

    /** The instance that signed the request, as a member of the network it is in, or why it is none. */
    const member = Effect.flatMap(signer, memberOf);

    const adminOperators = Array.filter(operators, (operator) => operator.role === "admin" || operator.role === "recovery");

    /**
     * Who manages by a bearer token: an account by its access token (`mka_`), an operator the deployment names with
     * the role `admin` (who may do anything only until the API has an admin by role: it bootstraps the first, as
     * `MINEKUBE_OPERATORS` promises, and is a token like any other after) or `recovery` (always), or else a token of
     * some other issuer, which the OIDC rules of the network or of the API decide (`proved`).
     */
    const manager = (credential: string): Effect.Effect<Managing, Unauthorized> =>
      String.startsWith(credential, "mka_")
        ? Effect.gen(function* () {
          const account = yield* inRuntime(accounts().authenticate(credential));
          if (account === undefined) return yield* Unauthorized.make({ reason: "Not signed in, or the access token ran out. Run mk login" });
          return { _tag: "Account" as const, player: account.player };
        })
        : Identity.trusted(credential, adminOperators).pipe(
          // An operator is an admin until the API has one by role: an OIDC rule that is there and has `admin`.
          Effect.andThen((trusted) =>
            Array.some(trusted.rules, (rule) => rule.role === "recovery")
              ? Effect.succeed<Managing>({ _tag: "Operator" })
              : inRuntime(Effect.all([accounts().apiAccess(), accounts().apiRules()], { concurrency: 2 })).pipe(Effect.map(([grants, rules]): Managing => {
                const ids = new Set(Array.map(rules, ({ id }) => `oidc:${id}`));
                const byRole = Array.some(grants, (grant) => grant.role === "admin" && ids.has(grant.subject));
                return byRole ? { _tag: "Token", credential: Redacted.make(credential) } : { _tag: "Operator" };
              }))),
          Effect.orElseSucceed((): Managing => ({ _tag: "Token", credential: Redacted.make(credential) })),
        );

    /**
     * Counts a request of `caller` against its limit (`InstanceRequests`, per caller and stage), refused with 429 past
     * it. The limit holds per Cloudflare location, which is enough to keep one caller from crowding out the others.
     */
    const throttled = (caller: string, limiter = throttle) =>
      inRuntime(limiter.limit({ key: `${domain} ${caller}` })).pipe(
        // A limiter that fails lets the request through: it guards the network's object, it never decides access.
        Effect.orElseSucceed(() => ({ success: true })),
        Effect.flatMap(({ success }) => (success ? Effect.void : Effect.fail(TooManyRequests.make({ reason: `Too many requests; try again in ${throttlePeriod} seconds` })))),
      );

    /**
     * Counts an enrollment token that let the key `id` in nowhere (unknown, replaced, spent or run out) against the
     * address it came from (`throttled`), or the key without one: 429 past the limit. Only those: the managed instances
     * of a cluster share its address, and a round of them starting, or restarting with their spent tokens, is no guess.
     */
    const guessed = (id: string) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => throttled(`enrollment ${request.headers["cf-connecting-ip"] ?? id}`));

    /**
     * The host whose own key signed `token`, for requests to `origin`: the key it enrolled, read now (`Hosts.publicKey`),
     * so a revoked key stops working at once. Short-lived, and signed for each request (`Identity.hostToken`).
     */
    const hostOf = (token: string, origin: string) =>
      Identity.hostToken(token, { origin, key: (host) => inRuntime(hostIndexes.getByName(host).publicKey()) }).pipe(
        Effect.mapError(({ reason }) => Unauthorized.make({ reason: `Hosts only: ${reason}` })),
      );

    const middleware = Layer.mergeAll(
      Layer.succeed(SignedByInstance, {
        proof: (httpEffect) => Effect.flatMap(signer, (id) => Effect.provideService(httpEffect, Signer, { id })),
      }),
      Layer.succeed(NetworkMember, {
        proof: (httpEffect) => Effect.provideServiceEffect(httpEffect, Member, member),
      }),
      // One middleware for both kinds of caller, which tells them apart by the credential the request shows: a
      // signature makes it a member, a bearer token an account, an operator or an OIDC token. Operators are not counted against a limit.
      Layer.succeed(MemberOrOwner, (httpEffect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bearer = Option.getOrUndefined(Option.map(String.match(request.headers.authorization ?? "", /^Bearer (.+)$/iu), (match) => match[1] ?? ""));
          if (bearer === undefined) {
            if (request.headers[proofHeaders.signature] === undefined) {
              return yield* Unauthorized.make({ reason: "Sign the request with the instance key, or show a token: mk login, or an admin's" });
            }
            // Counted as soon as the signature checks out, before the directory and the network are asked, so a key
            // past its limit costs no object a call, member or not.
            const id = yield* signer;
            yield* throttled(`member ${id}`);
            const found = yield* memberOf(id);
            return yield* Effect.provideService(httpEffect, Caller, { _tag: "Member", id: found.id, network: found.network });
          }
          const managing = yield* manager(bearer);
          if (managing._tag === "Account") yield* throttled(`account ${managing.player.id}`);
          return yield* Effect.provideService(httpEffect, Caller, managing);
        })),
      Layer.succeed(HostToken, {
        bearer: (httpEffect, { credential }) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const id = yield* hostOf(Redacted.value(credential), new URL(request.originalUrl).origin);
            return yield* Effect.provideService(httpEffect, Host, { id });
          }),
      }),
      Layer.succeed(RelayToken, { bearer: operator("relay", "Relays only") }),
      Layer.succeed(AdminToken, {
        // An account's access token says what it is by its prefix; anything else must be an admin's token.
        bearer: (httpEffect, { credential }) => Effect.provideServiceEffect(httpEffect, Manager, manager(Redacted.value(credential))),
      }),
      Layer.succeed(LoginToken, {
        // A member server's token for the login audience (its instance key signs it): the API checks it against the keys
        // its network has now, and asks the engine whether `api#login_server` is given to that network's servers (or to
        // an instance of it). Its subject is the instance id, so each login server's requests count against its own limit.
        bearer: (httpEffect, { credential }) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const token = yield* Identity.memberToken(Redacted.value(credential), {
              origin: new URL(request.originalUrl).origin,
              audience: Roles.loginAudience,
              members: (network) => inRuntime(networks.getByName(network).members()),
            }).pipe(Effect.mapError(({ reason }) => Unauthorized.make({ reason: `Login servers only: ${reason}` })));
            const who = Access.memberOf(token.network, token.id);
            if (!(yield* inRuntime(accounts().apiAuthorize(["login_server"], who)))) {
              return yield* Unauthorized.make({ reason: `Login servers only: ${token.network} is no login server of this API` });
            }
            // Only a server its network made for itself: a managed instance, or one an invite let in. A server that a
            // `join` role let in (an OIDC rule, another network's servers) is anyone's the rule matches.
            if (!(yield* inRuntime(networks.getByName(token.network).vouched(token.id)))) {
              return yield* Unauthorized.make({ reason: `Login servers only: this server joined ${token.network} by a join role; only its managed instances and the servers it invited hand out login codes` });
            }
            return yield* Effect.provideService(httpEffect, LoginServer, { subject: token.id });
          }),
      }),
      Layer.succeed(AccountToken, {
        bearer: (httpEffect, { credential }) =>
          Effect.gen(function* () {
            const account = yield* inRuntime(accounts().authenticate(Redacted.value(credential)));
            if (account === undefined) return yield* Unauthorized.make({ reason: "Not signed in, or the access token ran out. Run mk login" });
            return yield* Effect.provideService(httpEffect, Account, account);
          }),
      }),
      HttpApiMiddleware.layerSchemaErrorTransform(Refusals, (error) => {
        switch (error.kind) {
          // A path that names no network is a path the API does not serve.
          case "Params":
            return Effect.fail(NotFound.make({ reason: "Not found" }));
          case "Query":
          case "Headers":
          case "Payload":
            return Effect.fail(BadRequest.make({ reason: error.cause.message }));
          default:
            return Effect.fail(error);
        }
      }),
    );

    const instance = HttpApiBuilder.group(MinekubeApi, "instance", (handlers) =>
      handlers
        .handle("select", ({ query }) =>
          Effect.gen(function* () {
            const caller = yield* Member;
            return yield* networks.getByName(caller.network).select(query.selector ?? {});
          }))
        .handle("peers", () =>
          Effect.gen(function* () {
            const caller = yield* Member;
            const instances = yield* networks.getByName(caller.network).members();
            return { relays: Array.map(caller.relays, (relay) => relay.id), instances };
          }))
        .handle("bundle", ({ params }) =>
          Effect.gen(function* () {
            const caller = yield* Member;
            const object = yield* bundles.get(bundleKey(caller.network, params.digest)).pipe(Effect.orDie);
            if (object === null) return yield* NotFound.make({ reason: `No bundle ${params.digest} in ${caller.network}` });
            return yield* object.text().pipe(Effect.orDie);
          })));

    /**
     * The grant a token of another issuer gives `id` at `network`, if a `join` of the network covers it, else `refuse`
     * with the reason. A token of a network on this API (`Identity.memberToken`) is checked against the keys that
     * network's members have now, for the audience `network`, and lets in only the server that signed it: the network's
     * `servers:<name>` join. Any other token is matched against the network's OIDC rules (`Identity.trusted`), whose
     * `oidc:<id>` joins decide, with the labels of the rule that let it in. What the token proves goes to the engine as
     * contextual tuples; it asks `join` of the network's object (`Network.joinedBy`).
     */
    const joinedBy = Effect.fn(function* <E>(
      token: string,
      id: string,
      network: string,
      origin: string,
      refuse: (reason: string) => Effect.Effect<undefined, E>,
    ) {
      const target = networks.getByName(network);
      const scope = Access.networkScope(network);
      const member = yield* Effect.result(Identity.memberToken(token, { origin, audience: network, members: (name) => networks.getByName(name).members() }));
      if (member._tag === "Success") {
        // Another network's token names the member that signed it: it lets in that server's own key only, or any member could bring any key along.
        if (member.success.id !== id) return yield* refuse("a token of another network lets in only the server that signed it");
        const subject = `servers:${member.success.network}`;
        const via = Access.memberOf(member.success.network, member.success.id);
        const joined = yield* target.joinedBy(network, [{ subject, who: via }]);
        return joined === undefined ? yield* refuse(`${network} gives no role join to the servers of ${member.success.network}`) : { labels: {}, rule: joined };
      }
      // A token of a network of this API that does not check out is refused as that, not read again as any other issuer's.
      if (member.failure.reason !== Identity.notNetworkToken && member.failure.reason !== "the token is not a signed JWT") return yield* refuse(member.failure.reason);
      const entries = yield* target.oidcRules();
      const trusted = yield* Effect.result(Identity.trusted(token, Array.map(entries, Identity.tokenRule)));
      if (trusted._tag === "Failure") return yield* refuse(trusted.failure.reason);
      const candidates = Array.map(trusted.success.rules, (rule) => ({ subject: `oidc:${rule.id}`, who: { subject: Access.principal, contextual: Access.matches(scope, [rule.id]) } satisfies Access.Who, rule }));
      const joined = yield* target.joinedBy(network, candidates);
      const rule = Array.findFirst(candidates, (candidate) => candidate.subject === joined);
      if (joined === undefined || Option.isNone(rule)) return yield* refuse(`${network} gives no role join to the OIDC rules that cover this token`);
      return { labels: rule.value.rule.labels ?? {}, rule: joined };
    });

    const join = HttpApiBuilder.group(MinekubeApi, "join", (handlers) =>
      handlers.handle("join", ({ payload, request }) =>
        Effect.gen(function* () {
          const { id } = yield* Signer;
          const origin = new URL(request.originalUrl).origin;
          // A member stays in: a server that restarts shows its used invite, or a token gone stale (`Membership.rejoin`).
          const enrolling = String.startsWith(payload.token, Managed.tokenPrefix);
          const { quiet, bound, owner } = yield* ahead(id, payload.network);
          if (owner !== undefined) {
            return yield* Forbidden.make({ reason: `Not let into ${payload.network}: this server is a managed instance's in ${owner}, and stays there` });
          }
          // A managed instance's key stays its instance's, whatever else it shows: no invite is used up, no rule moves it.
          if (bound && !enrolling) return { id, network: payload.network };
          const refuse = (reason: string) =>
            quiet ? Effect.undefined : Effect.fail(Forbidden.make({ reason: `Not let into ${payload.network}: ${reason}` }));
          const invite = String.startsWith(payload.token, invitePrefix) ? yield* withWebCrypto(Accounts.digest(payload.token)) : undefined;
          // A managed instance's token (`mke_`), which its host asked for: the network names the instance and its
          // generation, which its admission fences (`Network.admit`), and spends it there.
          const enrollment = enrolling ? yield* withWebCrypto(Accounts.digest(payload.token)) : undefined;
          const grant: Grant | undefined = invite !== undefined
            ? yield* Effect.flatMap(directory().useInvite(invite, id, payload.network), (used) =>
              used._tag === "Invited" ? Effect.succeed({ labels: used.labels, invite }) : refuse("the invite is unknown, used or ran out"))
            : enrollment !== undefined
            ? yield* Effect.flatMap(networks.getByName(payload.network).enrollment(enrollment, id), (enrolled) =>
              enrolled._tag === "Enrolled"
                ? Effect.succeed(enrolled.grant)
                : quiet
                ? Effect.undefined
                : Effect.andThen(guessed(id), refuse("the token is unknown, used, replaced or ran out")))
            : yield* joinedBy(payload.token, id, payload.network, origin, refuse);
          if (grant !== undefined) {
            const entered = yield* enter(id, payload.network, grant);
            if (entered._tag !== "Entered") return yield* notEntered(payload.network, entered);
          }
          return { id, network: payload.network };
        })));

    const relay = HttpApiBuilder.group(MinekubeApi, "relay", (handlers) =>
      handlers
        .handle("route", ({ query }) =>
          Effect.gen(function* () {
            const host = String.toLowerCase(query.host);
            const target = Instances.routeOf(host, domain, query.default);
            const answer = target === undefined ? undefined : yield* networks.getByName(target.network).routeFor(target.network, query.wake === true, target.instance);
            if (answer === undefined) return yield* NotFound.make({ reason: `No network for ${host}` });
            return answer;
          }))
        .handle("announce", ({ payload }) => directory().announceRelay(payload)));

    /**
     * Delivers the network's owner roles that its outbox holds to the account object's index (`Outbox`): the changes the
     * network made (`pending`), then their acknowledgement once the index has them (`acked`). One call of one object per
     * step, never one object through another; a Worker that stops between leaves the entries pending, which the index
     * skips when delivered again, and the next change or read of the network's roles settles them. Failures are only
     * logged: the roles themselves are written already.
     */
    const settle = (network: string) =>
      Effect.gen(function* () {
        const target = networks.getByName(network);
        for (;;) {
          const { source, entries, last } = yield* target.pending();
          if (last === undefined) return;
          if (entries.length > 0) yield* accounts().deliver(source, entries);
          yield* target.acked(last);
        }
      }).pipe(Effect.catchCause((cause) => Effect.logWarning(`The owners of ${network} were not delivered to the index yet`, cause)));

    /** What a caller proves with a token of an issuer: the OIDC rules of `scope` it matches, the engine's subject for it and their ids. */
    const proved = (credential: Redacted.Redacted<string>, entries: ReadonlyArray<Roles.OidcRuleEntry>, scope: Access.Scope) =>
      Identity.trusted(Redacted.value(credential), Array.map(entries, Identity.tokenRule)).pipe(
        Effect.map(({ rules }) => {
          const ids = Array.map(rules, (rule) => rule.id);
          return { who: { subject: Access.principal, contextual: Access.matches(scope, ids) } satisfies Access.Who, ids };
        }),
      );

    /**
     * Whether the caller is an admin of the API (`api#admin`, the engine's check in the `Accounts` object): an operator the
     * deployment names until the API has an admin by role, a token of an issuer if an OIDC rule of the API covers it and
     * has the role. Never an account: its session came from a login server's code, and a login server vouching for an
     * admin would make whoever deploys to it one. Says why not, in words for the caller.
     */
    const isApiAdmin = (caller: (typeof Caller)["Service"]) =>
      Effect.gen(function* () {
        if (caller._tag === "Operator") return { admin: true as const, by: "admin" };
        if (caller._tag === "Token") {
          const entries = yield* accounts().apiRules();
          const matched = yield* Effect.result(proved(caller.credential, entries, Access.apiScope));
          if (matched._tag === "Failure") return { admin: false as const, reason: matched.failure.reason };
          const admin = yield* accounts().apiAuthorize(["admin"], matched.success.who);
          return admin ? { admin: true as const, by: `oidc:${matched.success.ids[0] ?? ""}` } : { admin: false as const, reason: "" };
        }
        return { admin: false as const, reason: "" };
      });

    /**
     * Lets the caller at `network` if it has one of `roles` there (the network's engine check), else if it is an admin of
     * the API (`isApiAdmin`: the API's admins reach every network), else says why not, in words that say what to do:
     * 404 for a network that does not exist yet (how to create it), 403 otherwise. `by` names who it is, for what it
     * writes (a revision's author); `via` says whether an admin of the API did, which marks a network an admin invites servers
     * into (`used`). A member server of the network passes by its signature (`Access.memberOf`).
     */
    const holds = Effect.fn(function* (caller: (typeof Caller)["Service"], network: string, roles: ReadonlyArray<Roles.Role>) {
      if (caller._tag === "Operator") return { by: "admin", via: "api" as const };
      if (caller._tag === "Member" && caller.network !== network) return yield* Forbidden.make({ reason: `This instance is in ${caller.network}, not ${network}` });
      const target = networks.getByName(network);
      let proof: { readonly who: Access.Who; readonly by: string } | undefined;
      let why = "";
      if (caller._tag === "Member") proof = { who: Access.memberOf(network, caller.id), by: `instance ${String.slice(caller.id, 0, 12)}` };
      else if (caller._tag === "Account") proof = { who: Access.account(caller.player.id), by: caller.player.name };
      else {
        const entries = yield* target.oidcRules();
        const matched = yield* Effect.result(proved(caller.credential, entries, Access.networkScope(network)));
        if (matched._tag === "Success") proof = { who: matched.success.who, by: `oidc:${matched.success.ids[0] ?? ""}` };
        else why = matched.failure.reason;
      }
      let free = false;
      let owned = true;
      if (proof !== undefined) {
        const answer = yield* target.authorize(network, roles, proof.who);
        if (answer.settle) yield* settle(network);
        if (answer.allowed) return { by: proof.by, via: "network" as const };
        free = answer.free;
        owned = answer.owned;
      }
      if (caller._tag !== "Member") {
        const admin = yield* isApiAdmin(caller);
        if (admin.admin) return { by: admin.by, via: "api" as const };
        if (why === "") why = admin.reason;
      }
      if (free) return yield* NotFound.make({ reason: `No network ${network}. Create it with mk network create ${network}` });
      // A token no rule of the network or of the API takes proves nothing: 401, not a role missing (403).
      if (caller._tag === "Token" && proof === undefined) return yield* Unauthorized.make({ reason: why === "" ? "The token proves nothing here" : why });
      if (caller._tag === "Account" && proof !== undefined) {
        return yield* Forbidden.make({ reason: owned ? `${network} belongs to another account` : `${network} has no owner: only admins of this API manage it` });
      }
      const needs = roles[0] ?? "admin";
      return yield* Forbidden.make({
        reason: `${why === "" ? "" : `${why}; `}this needs the ${needs} role on ${network}: an owner or admin of it gives it with mk access add ${needs} --network ${network}`,
      });
    });

    /** Lets the request's manager at `network` with one of `roles` (`holds`). */
    const manage = Effect.fn(function* (network: string, roles: ReadonlyArray<Roles.Role>) {
      const caller = yield* Manager;
      return yield* holds(caller, network, roles);
    });

    /**
     * Before an admin of the API lets servers into `network`: marks it, so no account takes it while those servers have
     * not connected yet. A network somebody has a role on is taken anyway.
     */
    const used = (access: { readonly via: "api" | "network" }, network: string) =>
      access.via === "api" ? networks.getByName(network).use() : Effect.void;

    /** Stores new bundles of `network` (each once) and returns their revision, not yet assigned. */
    const upload = Effect.fn(function* (network: string, sources: ReadonlyArray<BundleSource>, by: string, description: Pick<Revision, "message" | "tag">) {
      if (sources.length === 0) return yield* BadRequest.make({ reason: "No bundles to upload" });
      const names = new Set(Array.map(sources, ({ name, platform }) => `${platform} ${name}`));
      if (names.size !== sources.length) return yield* BadRequest.make({ reason: "Two bundles of one platform have the same name" });
      const stored = yield* Effect.forEach(sources, ({ name, platform, source, version }) =>
        Effect.gen(function* () {
          const bytes = new TextEncoder().encode(source);
          if (bytes.length > maxBundleBytes) return yield* BadRequest.make({ reason: `${name} is larger than ${maxBundleBytes / 1024 / 1024} MB` });
          const digest = yield* Revisions.digest(bytes);
          const key = bundleKey(network, digest);
          if ((yield* bundles.head(key).pipe(Effect.orDie)) === null) yield* bundles.put(key, bytes).pipe(Effect.orDie);
          return { name, platform, digest, ...(version === undefined ? {} : { version }) } satisfies Bundle;
        }), { concurrency: 1 });
      const id = yield* Revisions.id(stored);
      const now = yield* Clock.currentTimeMillis;
      return { id, bundles: Revisions.sorted(stored), createdAt: now, by, ...description } satisfies Revision;
    }, withWebCrypto);

    /** A selector as the network keeps it: parsed and written back, so equal selectors are one key. */
    const normalized = (selector: string) =>
      Schema.decodeEffect(LabelSelector.FromString)(selector).pipe(
        Effect.mapBoth({ onSuccess: LabelSelector.format, onFailure: (error) => BadRequest.make({ reason: `Invalid selector: ${error.message}` }) }),
      );

    /** The revision a lookup in `network` found for `ref`, or why there is none. */
    const found = (network: string, ref: string, lookup: Revisions.Lookup): Effect.Effect<Revision, NotFound | BadRequest> => {
      switch (lookup._tag) {
        case "Found":
          return Effect.succeed(lookup.revision);
        case "Missing":
          return Effect.fail(NotFound.make({ reason: `${network} has no revision ${ref}` }));
        case "Ambiguous":
          return Effect.fail(BadRequest.make({ reason: `More than one revision of ${network} starts with ${ref}, such as ${Array.join(lookup.ids, " and ")}; name more of it` }));
      }
    };

    const admin = HttpApiBuilder.group(MinekubeApi, "admin", (handlers) =>
      handlers
        .handle("claim", ({ payload }) =>
          Effect.gen(function* () {
            const access = yield* manage(payload.network, ["admin"]);
            const id = yield* directory().waiting(payload.code);
            if (id === undefined) return yield* NotFound.make({ reason: "No instance waits with this code; it may have expired" });
            yield* used(access, payload.network);
            const entered = yield* enter(id, payload.network, { labels: {} });
            if (entered._tag !== "Entered") return yield* notEntered(payload.network, entered);
            return { id, network: payload.network };
          }))
        .handle("admit", ({ payload }) =>
          Effect.gen(function* () {
            const caller = yield* Manager;
            // A network's owner runs code on its servers (`mk deploy`), so a server joins only by showing something
            // only its operator has: the code it logs (`claim`), an invite, or a token a `join` of the network covers. A
            // key alone is public, so only admins of the API put one into a network.
            const admin = yield* isApiAdmin(caller);
            if (!admin.admin) {
              return yield* Forbidden.make({
                reason: "Owners add a server with the code it logs (mk claim), an invite (mk network invite) or a join role for an OIDC rule (mk access add join)",
              });
            }
            const { owner } = yield* ahead(payload.id, payload.network);
            if (owner !== undefined) return yield* Forbidden.make({ reason: `${payload.id} is a managed instance's key in ${owner}: delete or replace that instance first` });
            yield* used({ via: "api" }, payload.network);
            const entered = yield* enter(payload.id, payload.network, { labels: {} });
            if (entered._tag !== "Entered") return yield* notEntered(payload.network, entered);
            return { id: payload.id, network: payload.network };
          }))
        .handle("publish", ({ payload }) =>
          Effect.gen(function* () {
            const { by } = yield* manage(payload.network, ["deployer"]);
            const selector = payload.selector === undefined ? undefined : yield* normalized(payload.selector);
            const network = networks.getByName(payload.network);
            const ref = payload.revision;
            if (ref !== undefined) {
              if (selector === undefined) return yield* BadRequest.make({ reason: `Name the selector to assign revision ${ref} to` });
              const lookup = yield* network.find(ref);
              const revision = yield* found(payload.network, ref, lookup);
              return yield* network.publish(revision, selector, by);
            }
            const description = { ...(payload.message === undefined ? {} : { message: payload.message }), ...(payload.tag === undefined ? {} : { tag: payload.tag }) };
            const revision = yield* upload(payload.network, payload.bundles ?? [], by, description);
            // Stored without an assignment by a method the Network got in the deploy before this one.
            return selector === undefined ? yield* network.store(revision) : yield* network.publish(revision, selector, by);
          }))
        .handle("rollback", ({ payload }) =>
          Effect.gen(function* () {
            const { by } = yield* manage(payload.network, ["deployer"]);
            const selector = yield* normalized(payload.selector);
            const result = yield* networks.getByName(payload.network).rollback(selector, by, payload.revision);
            switch (result._tag) {
              case "Found":
                return result.revision;
              case "Unassigned":
                return yield* NotFound.make({ reason: `${payload.network} assigns nothing to that selector, so there is nothing to roll back` });
              case "NoPrevious":
                return yield* NotFound.make({ reason: `That selector ran no revision before ${String.slice(result.running, 0, 12)}; name one` });
              case "Missing":
              case "Ambiguous":
                if (payload.revision === undefined) return yield* NotFound.make({ reason: `${payload.network} no longer has the revision that selector ran before; name one` });
                return yield* found(payload.network, payload.revision, result);
            }
          }))
        .handle("invite", ({ payload }) =>
          Effect.gen(function* () {
            const access = yield* manage(payload.network, ["admin"]);
            // An API admin's invite marks the network, so no account takes it before the invited server joins.
            yield* used(access, payload.network);
            const token = yield* Accounts.newToken("mki");
            const now = yield* Clock.currentTimeMillis;
            const expiresAt = now + (payload.lifetime === undefined ? inviteLifetime : payload.lifetime * 1000);
            const digest = yield* Accounts.digest(token);
            const kept = yield* directory().invite(digest, { network: payload.network, expiresAt, ...(payload.labels === undefined ? {} : { labels: payload.labels }) });
            if (kept?._tag === "TooManyInvites") {
              return yield* Forbidden.make({ reason: `${payload.network} has ${kept.max} unused invites; use them or wait until they run out` });
            }
            const relays = yield* directory().relays();
            return { network: payload.network, token, expiresAt, address: `${payload.network}.${domain}`, relays: Array.map(relays, (relay) => relay.url) };
          }).pipe(withWebCrypto))
        .handle("unpublish", ({ query }) =>
          Effect.gen(function* () {
            yield* manage(query.network, ["deployer"]);
            const selector = yield* normalized(query.selector);
            const ended = yield* networks.getByName(query.network).unpublish(selector);
            if (ended === undefined) return yield* NotFound.make({ reason: `${query.network} assigns nothing to that selector` });
            return ended;
          }))
        .handle("revisions", ({ query }) => Effect.andThen(manage(query.network, ["deployer"]), networks.getByName(query.network).revisions()))
        .handle("revision", ({ params, query }) =>
          Effect.gen(function* () {
            yield* manage(query.network, ["deployer"]);
            const lookup = yield* networks.getByName(query.network).find(params.revision);
            return yield* found(query.network, params.revision, lookup);
          })));

    /**
     * Lets the request's caller at the instances of `network` with one of `roles`: whoever manages it, and an instance
     * of its own network (which `allocator` includes: `Access.ts`, `network#instance`).
     */
    const allowed = Effect.fn(function* (network: string, roles: ReadonlyArray<Roles.Role>) {
      const caller = yield* Caller;
      yield* holds(caller, network, roles);
      return caller;
    });

    /** What reads a network's instances: whoever deploys to it or allocates its instances. */
    const reads = ["deployer", "allocator"] as const;

    const instances = HttpApiBuilder.group(MinekubeApi, "instances", (handlers) =>
      handlers
        // What the network grants and its hosts serve: whoever reaches its instances reads it, to plan a stack against it.
        .handle("hosts", ({ params }) => Effect.andThen(allowed(params.network, reads), networks.getByName(params.network).hosts()))
        .handle("ensure", ({ params, payload }) =>
          Effect.gen(function* () {
            yield* allowed(params.network, ["allocator"]);
            const network = networks.getByName(params.network);
            const ensured = yield* network.ensure(params.network, params.ref, payload);
            if (ensured._tag === "Created" || ensured._tag === "Unchanged") return ensured.record;
            // A network of an account made before the API had a default host gets it now, once, and is asked again.
            if (ensured._tag === "NoHost") {
              const founder = yield* network.founder();
              const hosted = founder === undefined ? yield* hostUnowned(params.network) : yield* hostByDefault(founder.id, params.network);
              if (hosted._tag === "Full") {
                return yield* Wire.NoHost.make({
                  network: params.network,
                  reason: fullReason(params.network, hosted.reason),
                  full: true,
                });
              }
              if (hosted._tag === "Hosted") {
                const again = yield* network.ensure(params.network, params.ref, payload);
                return again._tag === "Created" || again._tag === "Unchanged" ? again.record : yield* refusal(again, params.network);
              }
            }
            return yield* refusal(ensured, params.network);
          }))
        .handle("get", ({ params, query }) =>
          Effect.gen(function* () {
            yield* allowed(params.network, reads);
            const found = yield* networks.getByName(params.network).get(params.ref, query.after, query.wait);
            if (found._tag === "NotFound") return yield* NotFound.make({ reason: `${params.network} has no instance ${params.ref}` });
            return found.record;
          }))
        .handle("list", ({ params, query }) => Effect.andThen(allowed(params.network, reads), networks.getByName(params.network).watch(query.selector ?? {}, query.after, query.wait)))
        .handle("set", ({ params, payload }) =>
          Effect.gen(function* () {
            yield* allowed(params.network, ["allocator"]);
            const updated = yield* networks.getByName(params.network).set(params.ref, payload);
            if (updated._tag !== "Set") return yield* refusal(updated, params.network);
            // A new generation let the old key go: the directory follows, now or when the key next connects.
            if (updated.retired !== undefined) yield* release(updated.retired.id, params.network, updated.retired.epoch);
            return updated.record;
          }))
        .handle("delete", ({ params, query }) =>
          Effect.gen(function* () {
            // A member manages the network's managed instances; which servers join by themselves is its admins' (`admin`).
            const joined = /^[0-9a-f]{64}$/u.test(params.ref);
            const caller = yield* allowed(params.network, joined ? ["admin"] : ["allocator"]).pipe(
              Effect.catchTag("Forbidden", (refused) =>
                joined ? Effect.fail(Forbidden.make({ reason: `Only an admin of the network (or of the API) takes a server that joined by itself out: ${refused.reason}` })) : Effect.fail(refused)),
            );
            if (caller._tag === "Member" && joined) {
              return yield* Forbidden.make({ reason: "Only an admin of the network (or of the API) takes a server that joined by itself out" });
            }
            const removed = yield* networks.getByName(params.network).destroy(params.ref, query.ifGeneration);
            if (removed._tag !== "Deleted" && removed._tag !== "Removed") return yield* refusal(removed, params.network);
            // The network let the key go; the directory follows, now or when the key next connects.
            if (removed.retired !== undefined) yield* release(removed.retired.id, params.network, removed.retired.epoch);
            return removed._tag === "Removed" && removed.join !== undefined ? { join: removed.join } : {};
          })));

    /**
     * Lets the request's manager at the host `host` if it owns it (`host#owner`, the engine's check in the `Accounts`
     * object) or is an admin of the API (`isApiAdmin`: an operator is one), else says why not. 404 for an id nobody made.
     * Answers the host's claim: when it was made and who owns it.
     */
    const hostManager = Effect.fn(function* (host: string) {
      const claim = yield* accounts().hostGet(host);
      if (claim === undefined) return yield* NotFound.make({ reason: `No host ${host}: make it with mk hosts create ${host}` });
      const caller = yield* Manager;
      if (caller._tag === "Account" && (yield* accounts().hostAuthorize(host, Access.account(caller.player.id)))) return claim;
      const admin = yield* isApiAdmin(caller);
      if (admin.admin) return claim;
      return yield* Forbidden.make({ reason: `${host} belongs to ${claim.owner === undefined ? "nobody: only admins of this API manage it" : "another account"}` });
    });

    /** Whether a network holds a grant of `host`: in the host's index, or only in a network that uses it (one from before the index). */
    const grantedBeforeAccounts = (host: string) =>
      Effect.gen(function* () {
        if ((yield* hostIndexes.getByName(host).networkNames()).length > 0) return true;
        const users = yield* accounts().usersOfHost(host);
        const held = yield* Effect.forEach(users, (name) => networks.getByName(name).hosts(), { concurrency: 4 });
        return Array.some(Array.flatten(held), (entry) => entry.host === host && entry.grant !== undefined);
      });

    /** The host as its owner sees it: its claim, its key, and a pending enrollment code's expiry. */
    const hostRecordOf = (host: string, claim: { readonly createdAt: number; readonly owner?: string }) =>
      Effect.gen(function* () {
        const kept = yield* hostIndexes.getByName(host).keys();
        const now = yield* Clock.currentTimeMillis;
        return {
          host,
          ...(claim.owner === undefined ? {} : { owner: claim.owner }),
          createdAt: claim.createdAt,
          ...(kept.key === undefined ? {} : { key: kept.key }),
          ...(kept.enrollmentExpiresAt === undefined || kept.enrollmentExpiresAt <= now ? {} : { enrollmentExpiresAt: kept.enrollmentExpiresAt }),
        } satisfies HostsWire.HostRecord;
      });

    /**
     * Closes the sockets of `host` in every network that holds a grant of it or uses it, also a grant from before the
     * host's index (which only the network holds): its key is no longer who it was.
     */
    const closedHost = (host: string) =>
      Effect.gen(function* () {
        const granted = yield* hostIndexes.getByName(host).networkNames();
        const using = yield* accounts().usersOfHost(host);
        yield* Effect.forEach(Array.dedupe([...granted, ...using]), (name) => networks.getByName(name).closeHost(host), { concurrency: 4, discard: true });
      });

    /** A new enrollment code: `mkh_` and 32 random bytes. */
    const newEnrollmentCode = Effect.map(Effect.flatMap(SecureRandom.SecureRandom, (random) => random.randomBytes(32)), (bytes) => `${HostsWire.enrollmentPrefix}${Managed.base32(bytes)}`);

    /**
     * The networks that grant `host`, as its index has them once what it holds as pending was applied again: with
     * `resourceVersion`, once that changed, or after `wait` seconds. `capacity` is what the host says its grants may
     * add up to.
     */
    const grantedTo = (host: string, resourceVersion?: number, wait?: number, capacity?: HostIndex.Capacity) =>
      Effect.andThen(grants.settle(host), hostIndexes.getByName(host).networks(resourceVersion, wait, capacity));

    /** A change of the grant of `host` in `network` that a newer one came before: it stands, this one did nothing. */
    const superseded = (network: string, host: string) =>
      Wire.Conflict.make({ reason: `A newer change of what ${network} grants ${host} came at the same time, and stands: list it with mk hosts list --network ${network}` });

    const granting = HttpApiBuilder.group(MinekubeApi, "grant", (handlers) =>
      handlers
        // The host's half of hosting a network: its owner (or an admin of the API) offers it. The network's half is the
        // role `uses` (`Network.setGrant` applies the grant only while it is there). The index first, then the network,
        // which holds the grant: a Worker that stops between leaves it to the host's next read (`HostIndex.ts`).
        .handle("grant", ({ params, payload }) =>
          Effect.gen(function* () {
            yield* hostManager(params.host);
            const fault = yield* faultOf;
            const granted = yield* grants.set(params.host, params.network, payload, { fault });
            if (granted._tag === "OverCapacity" || granted._tag === "TooManyPending") return yield* Wire.Conflict.make({ reason: `${params.host} cannot take this grant of ${params.network}: ${granted.reason}` });
            if (granted._tag === "Superseded") return yield* superseded(params.network, params.host);
            // Kept as the host's offer, not applied, until the network says it uses the host.
            return { applied: granted._tag !== "Unused" };
          }))
        // 204 only once the network took the grant away.
        .handle("revoke", ({ params }) =>
          Effect.gen(function* () {
            yield* hostManager(params.host);
            const fault = yield* faultOf;
            const revoked = yield* grants.set(params.host, params.network, undefined, { fault });
            if (revoked._tag !== "Applied" && revoked._tag !== "Done") return yield* superseded(params.network, params.host);
            if (!revoked.had) return yield* NotFound.make({ reason: `${params.network} grants ${params.host} nothing` });
          }))
        .handle("granted", ({ params }) =>
          Effect.gen(function* () {
            yield* hostManager(params.host);
            yield* grants.settle(params.host);
            return yield* hostIndexes.getByName(params.host).offers();
          })));

    /** An account's hosts and the admins' (`Hosts.ts`): the claim of an id, its enrollment codes and its key. */
    const hostAccounts = HttpApiBuilder.group(MinekubeApi, "hosts", (handlers) =>
      handlers
        .handle("list", () =>
          Effect.gen(function* () {
            const caller = yield* Manager;
            if (caller._tag !== "Account") return yield* Forbidden.make({ reason: "Hosts belong to accounts: sign in with mk login to list yours" });
            const owned = yield* accounts().hostsOf(caller.player.id, HostsWire.maxHostsPerAccount);
            return yield* Effect.forEach(owned, ({ host, createdAt }) => hostRecordOf(host, { createdAt, owner: `account:${caller.player.id}` }), { concurrency: 4 });
          }))
        .handle("put", ({ params, payload }) =>
          Effect.gen(function* () {
            const caller = yield* Manager;
            const admin = (yield* isApiAdmin(caller)).admin;
            if (!admin && caller._tag !== "Account") return yield* Forbidden.make({ reason: "Hosts belong to accounts: sign in with mk login to make one" });
            const named = payload.owner;
            if (named !== undefined) {
              if (!admin) return yield* Forbidden.make({ reason: "Only admins of this API name another owner of a host" });
              if (!Schema.is(Schema.String.check(Schema.isPattern(/^account:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)))(named)) {
                return yield* BadRequest.make({ reason: "The owner is an account: account:<uuid>" });
              }
              if (!(yield* accounts().known(String.slice(named, "account:".length)))) return yield* BadRequest.make({ reason: `No ${named}: a player gets an account with mk login` });
            }
            if (!admin && Option.isSome(defaultHost) && defaultHost.value.host === params.host) {
              return yield* Forbidden.make({ reason: `${params.host} is the host this API grants on its own: pick another id` });
            }
            // A host from before accounts has grants and no claim: the API keeps it, and only its admins give it an owner.
            // A grant is a record, in the host's index or, made before it, in a network that uses the host; a network's
            // `uses` alone is no grant, as a customer may name a host before its provider makes it.
            if (!admin && (yield* accounts().hostGet(params.host)) === undefined && (yield* grantedBeforeAccounts(params.host))) {
              return yield* Forbidden.make({ reason: `${params.host} is a host this API keeps: pick another id` });
            }
            // An account makes its own; an operator's host has no owner until an admin names one, which is also the one
            // way an ownerless host (an operator's, or one from before accounts) gets an owner.
            const owner = named ?? (caller._tag === "Account" ? `account:${caller.player.id}` : undefined);
            const now = yield* Clock.currentTimeMillis;
            const claimed = yield* accounts().hostClaim(params.host, owner, now, admin && named !== undefined);
            if (claimed._tag === "Limit") return yield* Wire.Conflict.make({ reason: `You own ${claimed.max} hosts, the most one account may: delete one first (mk hosts delete)` });
            if (claimed._tag === "Retired") return yield* Wire.Conflict.make({ reason: `The host id ${params.host} was another host's, which networks may still name: pick another` });
            if (claimed._tag === "Exists") {
              // Asked again by whoever it is for: the same answer. Anyone else's: 409; one the API keeps (no owner): 403.
              const same = claimed.owner === owner || (admin && named === undefined && claimed.owner === undefined);
              if (!same && claimed.owner === undefined) return yield* Forbidden.make({ reason: `${params.host} is a host this API keeps: only its admins manage it` });
              if (!same) return yield* Wire.Conflict.make({ reason: claimed.owner !== undefined && admin ? `${params.host} belongs to ${claimed.owner}` : `The host id ${params.host} is taken: pick another` });
            }
            return yield* hostRecordOf(params.host, { createdAt: claimed.createdAt, ...(claimed._tag === "Created" || claimed._tag === "Adopted" ? (owner === undefined ? {} : { owner }) : claimed.owner === undefined ? {} : { owner: claimed.owner }) });
          }))
        .handle("get", ({ params }) =>
          Effect.gen(function* () {
            const claim = yield* hostManager(params.host);
            return yield* hostRecordOf(params.host, claim);
          }))
        // Its key first, so no token of it works, then its grants (each network takes its own away, which stops its
        // instances on the host), then what the host holds, and last the id: a delete that stops midway is run again.
        .handle("delete", ({ params }) =>
          Effect.gen(function* () {
            // A deleted host's id stays its owner's; an admin's delete of it frees it.
            const { admin } = yield* Effect.flatMap(Manager, isApiAdmin);
            if (admin && (yield* accounts().hostForget(params.host))) return;
            yield* hostManager(params.host);
            const index = hostIndexes.getByName(params.host);
            yield* index.revokeKey();
            yield* closedHost(params.host);
            const names = yield* index.networkNames();
            yield* Effect.forEach(names, (name) => grants.set(params.host, name, undefined), { concurrency: 4, discard: true });
            yield* index.wipe();
            yield* accounts().hostRelease(params.host);
          }))
        .handle("enrollment", ({ params }) =>
          Effect.gen(function* () {
            yield* hostManager(params.host);
            const code = yield* newEnrollmentCode;
            const digest = yield* Accounts.digest(code);
            const expiresAt = (yield* Clock.currentTimeMillis) + HostsWire.enrollmentLifetime;
            yield* hostIndexes.getByName(params.host).mint(digest, expiresAt);
            return { code, expiresAt };
          }).pipe(withWebCrypto))
        .handle("revokeKey", ({ params }) =>
          Effect.gen(function* () {
            yield* hostManager(params.host);
            yield* hostIndexes.getByName(params.host).revokeKey();
            yield* closedHost(params.host);
          })));

    /** A host enrolls (`Hosts.ts`): the code is its credential, shown once with the key it makes and proof that it holds it. */
    const hostEnrolling = HttpApiBuilder.group(MinekubeApi, "hostEnroll", (handlers) =>
      handlers.handle("enroll", ({ params, payload, request }) =>
        Effect.gen(function* () {
          const origin = new URL(request.originalUrl).origin;
          const digest = yield* Accounts.digest(payload.code);
          const proved = yield* Effect.result(Identity.hostProof(payload.proof, { host: params.host, key: payload.publicKey, origin, purpose: "enroll", bind: digest }));
          if (proved._tag === "Failure") return yield* Unauthorized.make({ reason: `The proof does not check out: ${proved.failure.reason}` });
          const claim = yield* accounts().hostGet(params.host);
          const now = yield* Clock.currentTimeMillis;
          const redeemed = claim === undefined ? undefined : yield* hostIndexes.getByName(params.host).redeem(digest, now, payload.publicKey);
          if (claim === undefined || redeemed === undefined || redeemed._tag === "Refused") {
            // Only a code that let nobody in counts against the address, as a join's token does (`guessed`).
            yield* guessed(params.host);
            return yield* Unauthorized.make({ reason: "The enrollment code is unknown, used, replaced or ran out: ask the host's owner for a new one (mk hosts enroll)" });
          }
          // A host that enrolled again (its key was lost) is no longer who its earlier key said: what that key opened ends.
          if (redeemed.replaced) yield* closedHost(params.host);
          return yield* hostRecordOf(params.host, claim);
        }).pipe(withWebCrypto)));

    /** A host reads and changes itself, by a token of its own key. */
    const hostSelf = HttpApiBuilder.group(MinekubeApi, "hostSelf", (handlers) =>
      handlers
        .handle("self", () =>
          Effect.gen(function* () {
            const { id } = yield* Host;
            yield* throttled(`host ${id}`);
            const claim = yield* accounts().hostGet(id);
            if (claim === undefined) return yield* NotFound.make({ reason: `No host ${id}` });
            return yield* hostRecordOf(id, claim);
          }))
        .handle("rotate", ({ payload, request }) =>
          Effect.gen(function* () {
            const { id } = yield* Host;
            yield* throttled(`host ${id}`);
            const index = hostIndexes.getByName(id);
            const current = yield* index.publicKey();
            if (current === undefined) return yield* Unauthorized.make({ reason: `${id} has no enrolled key` });
            const proved = yield* Effect.result(Identity.hostProof(payload.proof, {
              host: id,
              key: payload.publicKey,
              origin: new URL(request.originalUrl).origin,
              purpose: "rotate",
              bind: payload.publicKey.x,
            }));
            if (proved._tag === "Failure") return yield* BadRequest.make({ reason: `The proof does not check out: ${proved.failure.reason}` });
            const now = yield* Clock.currentTimeMillis;
            if (!(yield* index.rotate(current, payload.publicKey, now))) {
              return yield* Unauthorized.make({ reason: "The key changed meanwhile: another rotation came first" });
            }
            const claim = yield* accounts().hostGet(id);
            if (claim === undefined) return yield* NotFound.make({ reason: `No host ${id}` });
            return yield* hostRecordOf(id, claim);
          })));

    /** The words of a hostname for a refusal: the bare address is `@` in the path, and "the bare address" to a person. */
    const named = (network: string, hostname: string) => (hostname === apex ? `the bare address of ${network}` : `${hostname}.${network}`);

    // A network's deployers (`manage` checks the role). Each write is one call of the network, which decides
    // it in one transaction (`Routes.decide`).
    const routing = HttpApiBuilder.group(MinekubeApi, "routes", (handlers) =>
      handlers
        .handle("list", ({ params }) => Effect.andThen(manage(params.network, ["deployer"]), networks.getByName(params.network).routes()))
        .handle("put", ({ params, payload }) =>
          Effect.gen(function* () {
            yield* manage(params.network, ["deployer"]);
            const { hostname, network } = params;
            const result = yield* networks.getByName(network).putRoute(hostname, payload);
            switch (result._tag) {
              case "Written":
              case "Stands":
                return { hostname, selector: result.route.selector, revision: result.route.revision };
              case "Taken":
                return yield* Wire.Conflict.make({
                  reason: `${named(network, hostname)} leads to ${LabelSelector.format(result.route.selector)} already (revision ${result.route.revision}): ` +
                    "replace it on purpose (replace: \"any\", mk route set --replace) or pick another hostname",
                });
              case "Changed":
                return yield* Wire.Conflict.make({
                  reason: result.route === undefined
                    ? `${named(network, hostname)} has no route at revision ${payload.replace}: it was removed meanwhile`
                    : `${named(network, hostname)} leads to ${LabelSelector.format(result.route.selector)} now (revision ${result.route.revision}), not at revision ${payload.replace}: someone changed it`,
                });
              case "Full":
                return yield* Wire.Conflict.make({ reason: `${network} has ${maxRoutes} routes, the most it may: remove one first` });
            }
          }))
        .handle("remove", ({ params, query }) =>
          Effect.gen(function* () {
            yield* manage(params.network, ["deployer"]);
            const { hostname, network } = params;
            const result = yield* networks.getByName(network).removeRoute(hostname, query.ifRevision);
            switch (result._tag) {
              case "Remove":
                return;
              case "Missing":
                return yield* NotFound.make({ reason: `${named(network, hostname)} has no route` });
              case "Changed":
                return yield* Wire.Conflict.make({
                  reason: `${named(network, hostname)} leads to ${LabelSelector.format(result.route.selector)} now (revision ${result.route.revision}), not at revision ${query.ifRevision}: someone changed it, so it stays`,
                });
            }
          })));

    const hosts = HttpApiBuilder.group(MinekubeApi, "host", (handlers) =>
      handlers
        .handle("enroll", ({ params, payload }) =>
          Effect.gen(function* () {
            const { id: host } = yield* Host;
            // Made here and handed to the host alone: the network keeps its digest, and nothing logs it.
            const token = yield* Managed.newToken;
            const digest = yield* Accounts.digest(token);
            const enrolled = yield* networks.getByName(params.network).enroll(params.ref, payload.generation, host, digest, payload.rekey);
            switch (enrolled._tag) {
              case "NotAssigned":
                return yield* Forbidden.make({ reason: `${params.network} runs no instance ${params.ref} on ${host}` });
              case "Fenced":
                return yield* Wire.Conflict.make({ reason: `${params.ref} is not at generation ${payload.generation}` });
              case "Bound":
                return yield* Wire.Conflict.make({
                  reason: `${params.ref} has the key ${enrolled.member}; a new token takes it out only when asked for with rekey: ${enrolled.member}`,
                });
            }
            // A re-key let the instance's key go: the directory follows, now or when the key next connects.
            if (enrolled.retired !== undefined) yield* release(enrolled.retired.id, params.network, enrolled.retired.epoch);
            return { token, expiresAt: enrolled.expiresAt };
          }).pipe(withWebCrypto))
        .handle("observe", ({ params, payload }) =>
          Effect.gen(function* () {
            const { id: host } = yield* Host;
            const observed = yield* networks.getByName(params.network).observe(host, payload);
            if (observed._tag === "NotGranted") return yield* Wire.NotGranted.make({ network: params.network });
            // Keys the network may forget: the directory forgets their pointers, unless they moved on meanwhile, then
            // the network, which keeps what it knows of a key the directory still points; a failure between leaves
            // them to the host's next observation.
            const forgotten = yield* Effect.forEach(observed.forget, (retiree) =>
              Effect.map(directory().forget(retiree.id, params.network, retiree.epoch), (answer) => ({ ...retiree, directory: answer })), { concurrency: 1 });
            if (forgotten.length > 0) yield* networks.getByName(params.network).forgotten(forgotten);
          }))
        // Its own networks only: the host is the token's subject.
        // Counted per host, as the instance endpoints count their callers: a long-poll asks about twice a minute.
        .handle("networks", ({ query }) =>
          Effect.gen(function* () {
            const { id } = yield* Host;
            yield* throttled(`host ${id}`);
            const { maxRunning, maxMemoryMiB, maxVolumeMiB, freeVolumeMiB } = query;
            const capacity = maxRunning === undefined || maxMemoryMiB === undefined || maxVolumeMiB === undefined
              ? undefined
              : { maxRunning, maxMemoryMiB, maxVolumeMiB, ...(freeVolumeMiB === undefined ? {} : { freeVolumeMiB }) };
            return yield* grantedTo(id, query.resourceVersion, query.wait, capacity);
          })));

    const issuer = HttpApiBuilder.group(MinekubeApi, "issuer", (handlers) =>
      handlers
        // The issuer is the origin the caller reached the API at.
        .handle("discovery", ({ request, params }) =>
          Effect.succeed(Identity.discovery(issuerOf(new URL(request.originalUrl).origin, params.network))))
        .handle("jwks", ({ params }) =>
          Effect.map(networks.getByName(params.network).members(), (members) => ({ keys: Array.map(members, Identity.memberKey) }))));

    const login = HttpApiBuilder.group(MinekubeApi, "login", (handlers) =>
      handlers
        .handle("login", ({ payload }) => accounts().login(payload))
        .handle("player", ({ params }) =>
          Effect.gen(function* () {
            const { subject } = yield* LoginServer;
            // Each player of a login server counts on its own, so asking for one never uses up the others' requests;
            // all of a login server's together count against a limit of their own.
            yield* throttled(`login ${subject} ${params.player}`);
            yield* throttled(`login ${subject}`, loginThrottle);
            const { linked, networks: owned, truncated } = yield* accounts().linkedTo(params.player, playerNetworksLimit);
            // One network's object per step, four at a time: whether a revision is assigned, so something runs there.
            // A network that does not say counts as running nothing, and the others are listed all the same.
            const deployed = (name: string) =>
              networks.getByName(name).deployed().pipe(
                Effect.catchCause((cause) => Effect.as(Effect.logWarning(`Whether ${name} runs something is unknown: listed as not deployed`, cause), false)),
              );
            const listed = yield* Effect.forEach(owned, (name) => Effect.map(deployed(name), (running) => ({ name, deployed: running })), { concurrency: 4 });
            return { linked, networks: listed, truncated };
          })));

    /** A started session, or the reason it was refused. */
    const started = (result: { readonly _tag: "Started"; readonly session: Session } | { readonly _tag: "Refused"; readonly reason: string }) =>
      result._tag === "Started" ? Effect.succeed(result.session) : Effect.fail(Unauthorized.make({ reason: result.reason }));

    const session = HttpApiBuilder.group(MinekubeApi, "session", (handlers) =>
      handlers
        .handle("start", ({ payload }) => Effect.flatMap(accounts().start(payload.code, payload.device), started))
        .handle("refresh", ({ payload }) => Effect.flatMap(accounts().refresh(payload.refresh), started))
        .handle("hub", () => Effect.succeed(Option.isSome(loginHub) ? { address: loginHub.value, domain } : { domain })));

    const account = HttpApiBuilder.group(MinekubeApi, "account", (handlers) =>
      handlers
        .handle("me", () => Effect.map(Account, ({ player }) => player))
        .handle("create", ({ payload }) =>
          Effect.gen(function* () {
            const { player } = yield* Account;
            if (reservedNetworks.has(payload.network)) return yield* Forbidden.make({ reason: `${payload.network} is kept for Minekube; choose another name` });
            const network = networks.getByName(payload.network);
            if (!(yield* network.establish(payload.network, player))) {
              // The network's own founder decides, not the account's list, which an interrupted create may lack: what
              // it left undelivered goes to the index now, so the network shows in the owner's list again.
              const founder = yield* network.founder();
              if (founder?.id !== player.id) return yield* Forbidden.make({ reason: `${payload.network} is taken; choose another name` });
              yield* settle(payload.network);
              return yield* Forbidden.make({ reason: `${payload.network} is yours already` });
            }
            yield* settle(payload.network);
            // No host yet: the default host, if the API has one, comes with the network's first ensure.
            const hosting = yield* freeHosting(player.id, payload.network);
            return { network: payload.network, owner: player, ...(hosting === undefined ? {} : { hosting }) };
          }))
        .handle("networks", () => Effect.flatMap(Account, ({ player }) => accounts().owned(player.id)))
        .handle("logout", () => Effect.flatMap(Account, ({ session }) => accounts().logout(session))));

    /** Whether a role is of a network (and not only of the API): `login_server` is the API's. */
    const networkRole = (role: Roles.Role) => Array.some(Roles.NetworkRole.literals, (known) => known === role);

    /** Why `change` refuses, as the API's refusal. */
    const refusedChange = (refused: { readonly _tag: "BadRequest" | "Conflict"; readonly reason: string }) =>
      refused._tag === "BadRequest" ? Effect.fail(BadRequest.make({ reason: refused.reason })) : Effect.fail(Wire.Conflict.make({ reason: refused.reason }));

    /** The accounts `change` gives a role to must have logged in once: a role never goes to a name nobody has (`known`). */
    const known = Effect.fn(function* (adds: ReadonlyArray<Roles.Grant>) {
      for (const grant of adds) {
        if (!String.startsWith(grant.subject, "account:")) continue;
        const id = String.slice(grant.subject, "account:".length);
        if (!(yield* accounts().known(id))) {
          return yield* BadRequest.make({ reason: `No account ${id}: a player gets one with mk login, which a role is only given to` });
        }
      }
    });

    /** What a role change of `network` did, for the Worker's other steps: the keys it let go leave the directory, the owners reach the index. */
    const followed = Effect.fn(function* (network: string, evicted: ReadonlyArray<{ readonly id: string; readonly epoch: number }>) {
      yield* Effect.forEach(evicted, ({ id, epoch }) => release(id, network, epoch), { concurrency: 1, discard: true });
      yield* settle(network);
    });

    const accessApi = HttpApiBuilder.group(MinekubeApi, "access", (handlers) =>
      handlers
        .handle("list", ({ params }) =>
          Effect.gen(function* () {
            yield* manage(params.network, ["admin"]);
            const { grants, settle: owing } = yield* networks.getByName(params.network).access(params.network);
            if (owing) yield* settle(params.network);
            return { grants, max: Roles.maxGrants };
          }))
        .handle("change", ({ params, payload }) =>
          Effect.gen(function* () {
            const asked = { adds: payload.adds ?? [], removes: payload.removes ?? [] };
            // Owners name owners; an admin names everyone else.
            const owners = Array.some([...asked.adds, ...asked.removes], (grant) => grant.role === "owner");
            yield* manage(params.network, [owners ? "owner" : "admin"]);
            const roles = Array.filter([...asked.adds, ...asked.removes], (grant) => !networkRole(grant.role));
            if (roles.length > 0) return yield* BadRequest.make({ reason: `${roles[0]?.role ?? ""} is no role of a network: ${Array.join(Roles.NetworkRole.literals, ", ")}` });
            yield* known(asked.adds);
            const result = yield* networks.getByName(params.network).change(params.network, asked);
            if (result._tag !== "Changed") return yield* refusedChange(result);
            yield* followed(params.network, result.evicted);
            // A host the network uses now applies the grants its owner offered it: they were waiting for this half.
            const used = Array.filter(result.added, (grant) => grant.role === "uses");
            yield* Effect.forEach(used, (grant) => grants.settle(String.slice(grant.subject, "host:".length)), { concurrency: 4, discard: true });
            return { added: result.added, removed: result.removed };
          }))
        .handle("check", ({ params, query }) =>
          Effect.gen(function* () {
            yield* manage(params.network, ["admin"]);
            if (!networkRole(query.role)) return yield* BadRequest.make({ reason: `${query.role} is no role of a network: ${Array.join(Roles.NetworkRole.literals, ", ")}` });
            const answer = yield* networks.getByName(params.network).authorize(params.network, [query.role], Access.whoIs(Access.networkScope(params.network), query.subject));
            return { allowed: answer.allowed };
          }))
        .handle("rules", ({ params }) => Effect.andThen(manage(params.network, ["admin"]), networks.getByName(params.network).oidcRules()))
        .handle("rule", ({ params }) =>
          Effect.gen(function* () {
            yield* manage(params.network, ["admin"]);
            const rule = yield* networks.getByName(params.network).rule(params.id);
            return rule ?? (yield* NotFound.make({ reason: `${params.network} has no OIDC rule ${params.id}` }));
          }))
        .handle("setRule", ({ params, payload }) =>
          Effect.gen(function* () {
            yield* manage(params.network, ["admin"]);
            const refused = Identity.invalidRule(payload);
            if (refused !== undefined) return yield* BadRequest.make({ reason: refused });
            const set = yield* networks.getByName(params.network).setRule(params.network, params.id, payload);
            if (set._tag === "Full") return yield* Wire.Conflict.make({ reason: `${params.network} has ${set.max} OIDC rules, the most it may: remove one first` });
            yield* followed(params.network, set.evicted);
          }))
        .handle("removeRule", ({ params }) =>
          Effect.gen(function* () {
            yield* manage(params.network, ["admin"]);
            // The rule, every role that names it and the keys it let in go in one step of the network; the directory follows.
            const { removed, evicted } = yield* networks.getByName(params.network).removeRule(params.network, params.id);
            yield* followed(params.network, evicted);
            if (!removed && evicted.length === 0) return yield* NotFound.make({ reason: `${params.network} has no OIDC rule ${params.id}` });
          })));

    /** Lets the request's manager through if it is an admin of the API (`isApiAdmin`). */
    const apiAdmin = Effect.gen(function* () {
      const caller = yield* Manager;
      const admin = yield* isApiAdmin(caller);
      if (!admin.admin) return yield* Forbidden.make({ reason: `${admin.reason === "" ? "" : `${admin.reason}; `}only admins of this API manage its access` });
    });

    const apiAccessApi = HttpApiBuilder.group(MinekubeApi, "apiAccess", (handlers) =>
      handlers
        .handle("list", () =>
          Effect.gen(function* () {
            yield* apiAdmin;
            return { grants: yield* accounts().apiAccess(), max: Roles.maxGrants };
          }))
        .handle("change", ({ payload }) =>
          Effect.gen(function* () {
            yield* apiAdmin;
            const asked = { adds: payload.adds ?? [], removes: payload.removes ?? [] };
            const roles = Array.filter([...asked.adds, ...asked.removes], (grant) => grant.role !== "admin" && grant.role !== "login_server");
            if (roles.length > 0) return yield* BadRequest.make({ reason: `${roles[0]?.role ?? ""} is no role of the API: admin, login_server` });
            yield* known(asked.adds);
            const result = yield* accounts().apiChange(asked);
            if (result._tag !== "Changed") return yield* refusedChange(result);
            return { added: result.added, removed: result.removed };
          }))
        .handle("check", ({ query }) =>
          Effect.gen(function* () {
            yield* apiAdmin;
            if (query.role !== "admin" && query.role !== "login_server") return yield* BadRequest.make({ reason: `${query.role} is no role of the API: admin, login_server` });
            return { allowed: yield* accounts().apiAuthorize([query.role], Access.whoIs(Access.apiScope, query.subject)) };
          }))
        .handle("rules", () => Effect.andThen(apiAdmin, accounts().apiRules()))
        .handle("rule", ({ params }) =>
          Effect.gen(function* () {
            yield* apiAdmin;
            const rule = yield* accounts().apiRule(params.id);
            return rule ?? (yield* NotFound.make({ reason: `The API has no OIDC rule ${params.id}` }));
          }))
        .handle("setRule", ({ params, payload }) =>
          Effect.gen(function* () {
            yield* apiAdmin;
            const refused = Identity.invalidRule(payload);
            if (refused !== undefined) return yield* BadRequest.make({ reason: refused });
            const set = yield* accounts().apiSetRule(params.id, payload);
            if (set._tag === "Full") return yield* Wire.Conflict.make({ reason: `The API has ${set.max} OIDC rules, the most it may: remove one first` });
          }))
        .handle("removeRule", ({ params }) =>
          Effect.gen(function* () {
            yield* apiAdmin;
            if (!(yield* accounts().apiRemoveRule(params.id))) return yield* NotFound.make({ reason: `The API has no OIDC rule ${params.id}` });
          })));

    const players = HttpApiBuilder.group(MinekubeApi, "players", (handlers) =>
      handlers.handle("player", ({ params }) =>
        Effect.gen(function* () {
          // An account's token or an operator's; a token of some issuer is a CI's and needs none of this.
          const caller = yield* Manager;
          if (caller._tag === "Token") return yield* Forbidden.make({ reason: "Players are looked up with an account or an operator" });
          return (yield* accounts().byName(params.name)) ?? (yield* NotFound.make({ reason: `No account of ${params.name}: they log in once with mk login` }));
        })));

    /** An instance's control channel: to its network, or to the directory while it belongs to none. */
    const connect = HttpRouter.add("GET", "/v1/connect", (request) =>
      Effect.gen(function* () {
        const upgrade = request.headers.upgrade;
        if (upgrade === undefined || String.toLowerCase(upgrade) !== "websocket") return text(426, "Expected a WebSocket");
        const id = yield* instanceOf(request);
        if (id === undefined) return text(401, unsigned);
        // Only the Worker names a host to a network (`hostHeader`), on the host route: never a caller here.
        const { [hostHeader]: _, ...headersIn } = request.headers;
        const located = yield* directory().locate(id);
        const { network, epoch, leaving, relays } = located;
        yield* settled(id, leaving);
        // The directory holds the channel only while the pointer is as located here (`Membership.waits`).
        const waiting = request.modify({ headers: { ...headersIn, [epochHeader]: `${epoch}` } });
        if (network === undefined) return yield* directory().fetch(waiting);
        const relaysJson = yield* Schema.encodeEffect(RelaysJson)(relays).pipe(Effect.orDie);
        const headers = { ...headersIn, [networkHeader]: network, [relaysHeader]: relaysJson, [epochHeader]: `${epoch}` };
        const response = yield* networks.getByName(network).fetch(request.modify({ headers }));
        // Its admission is yet to admit it: it waits in the directory, which sends it on once the network did.
        if (response.status === admitting) return yield* directory().fetch(waiting);
        if (response.status === 101) yield* confirm(id, located);
        if (response.status !== notMember) return response;
        // The network let the key go and the directory did not follow yet: it does now, and the key waits for a network.
        yield* release(id, network, epoch);
        return yield* directory().fetch(waiting);
      }));

    /**
     * A host's socket to a network that grants it (`Network.fetch`), with a token the host's own key signed: the
     * network's managed instances the host runs, and each change of them.
     */
    const hostSocket = HttpRouter.add("GET", "/v1/networks/:network/host", (request) =>
      Effect.gen(function* () {
        const upgrade = request.headers.upgrade;
        if (upgrade === undefined || String.toLowerCase(upgrade) !== "websocket") return text(426, "Expected a WebSocket");
        const { network } = yield* HttpRouter.params;
        if (network === undefined || !Schema.is(NetworkName)(network)) return text(404, "Not found");
        const bearer = Option.getOrUndefined(Option.map(String.match(request.headers.authorization ?? "", /^Bearer (.+)$/iu), (match) => match[1] ?? ""));
        if (bearer === undefined) return text(401, "Hosts only: show a token the host's own key signed");
        const host = yield* Effect.result(hostOf(bearer, new URL(request.originalUrl).origin));
        if (host._tag === "Failure") return text(401, host.failure.reason);
        const { [hostHeader]: _, ...headers } = request.headers;
        return yield* networks.getByName(network).fetch(request.modify({ headers: { ...headers, [hostHeader]: host.success, [networkHeader]: network } }));
      }));

    const routes = yield* HttpApiBuilder.layer(MinekubeApi).pipe(
      Layer.merge(connect),
      Layer.merge(hostSocket),
      Layer.provide([instance, join, relay, admin, instances, hosts, granting, hostAccounts, hostEnrolling, hostSelf, routing, accessApi, apiAccessApi, players, issuer, login, session, account]),
      Layer.provide(middleware),
      Layer.provide([Etag.layer, platform, Path.layer]),
      HttpRouter.toHttpEffect,
    );

    return {
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Alchemy's MainRpc index signature types every member's error as `any`; this one fails with HttpServerError.
      fetch: routes.pipe(
        Effect.provideService(ErrorReporter.CurrentErrorReporters, new Set([serverErrors])),
        // A caller past its limit learns when to ask again.
        Effect.map((response) => (response.status === 429 ? HttpServerResponse.setHeader(response, "retry-after", `${throttlePeriod}`) : response)),
        // Plain text for paths the API does not serve, as for every other refusal.
        Effect.catchReason("HttpServerError", "RouteNotFound", () => Effect.succeed(text(404, "Not found"))),
      ),
    };
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the Worker's entry point, where its bucket binding is provided.
  }).pipe(Effect.provide([Cloudflare.R2.ReadWriteBucketBinding, Cloudflare.RateLimitBinding])),
) {}
