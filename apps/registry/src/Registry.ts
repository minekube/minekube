import * as Cloudflare from "@alchemy.run/cloudflare";
import * as LabelSelector from "@minekube/network/LabelSelector";
import {
  type Assignment,
  type Bundle,
  type BundleSource,
  FromConnector,
  FromRegistry,
  invitePrefix,
  proof,
  proofHeaders,
  type Operator,
  Operators,
  type Player,
  RelayInfo,
  reservedNetworks,
  type Revision,
  type Route,
  type Session,
  type TrustRule,
} from "@minekube/network/Registry";
import {
  Account,
  AccountToken,
  AdminToken,
  BadRequest,
  Forbidden,
  LoginToken,
  Manager,
  Member,
  NetworkMember,
  NotFound,
  Refusals,
  RegistryApi,
  RelayToken,
  SignedByInstance,
  Signer,
  Unauthorized,
} from "@minekube/network/RegistryApi";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Config, Effect, Layer, Option, Path, Redacted, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Etag, HttpPlatform, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiMiddleware } from "effect/http-api";
import * as Accounts from "./Accounts.ts";
import * as Identity from "./Identity.ts";
import * as Instances from "./Instances.ts";
import * as Revisions from "./Revisions.ts";

// The registry: which instance belongs to which network, and how to reach the instances of a network.
// See docs/connector.md. The Worker holds no state and checks who is asking; each Durable Object owns its
// state alone, and the Worker calls each one directly, never one object through another.

const encodeMessage = Schema.encodeSync(Schema.fromJsonString(FromRegistry));
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(FromConnector));
const send = (socket: Cloudflare.WebSocket, message: FromRegistry) => socket.send(encodeMessage(message));

/**
 * The bundles of every network's revisions, content-addressed per network (`bundleKey`): an instance reads only its
 * own network's, and a bundle uploaded again is stored once.
 */
export const BundleBucket = Cloudflare.R2.Bucket("Bundles");

/** Where a bundle of `network` with `digest` lies in `BundleBucket`. */
const bundleKey = (network: string, digest: string) => `networks/${network}/bundles/${digest}`;

/** The largest bundle `mk publish` uploads. */
const maxBundleBytes = 25 * 1024 * 1024;

/** How long a claim code is good for; a new one follows. */
const codeLifetime = 15 * 60_000;

/** The header the Worker passes a checked instance id in, and the network's relays to `Network`. */
const relaysHeader = "x-minekube-relays";
/** The relays the Worker passes a network's control channel, as `JSON.stringify` writes them. */
const RelaysJson = Schema.fromJsonString(Schema.Array(RelayInfo));
const networkHeader = "x-minekube-network";

/** An invite to a network as the directory keeps it, under the digest of its token. */
interface StoredInvite {
  readonly network: string;
  readonly expiresAt: number;
  readonly labels?: Readonly<Record<string, string>>;
}

/** How long an invite works when `mk network invite` names no time. */
const inviteLifetime = 3600_000;

/** Unused invites a network may have at once. */
const maxInvites = 100;

/** Invites that ran out the directory forgets per new invite, so none waits on a long cleanup. */
const inviteCleanup = 100;

/** The key under which an invite is found by when it runs out: times sort as text with a fixed width. */
const inviteExpiry = (expiresAt: number, digest: string) => `inviteExpiry:${String(expiresAt).padStart(15, "0")}:${digest}`;

interface Pending {
  readonly id: string;
  readonly code: string;
  readonly expiresAt: number;
}

/**
 * Keys and the networks they belong to, claim codes, and Minekube's relays. One object for everything:
 * claims and relay announcements are rare, and each lookup is one read. An instance without a network
 * keeps its control channel here and gets a code (`Unclaimed`); `claim` puts it into a network and tells it
 * (`Joined`), and it connects again, to its `Network`.
 */
export class Directory extends Cloudflare.DurableObject<Directory>()(
  "Directory",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // Alchemy's two phases: the class sets up once, then returns the Effect each instance runs.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the Durable Object API takes an Effect of an Effect.
    return Effect.sync(() => {
      const storage = state.storage;

      /** Gives a waiting instance a fresh code and wakes the object when it runs out. */
      const issue = Effect.fn(function* (socket: Cloudflare.WebSocket, id: string) {
        const pending: Pending = { id, code: Instances.newCode(), expiresAt: Date.now() + codeLifetime };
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

      /**
       * Records the key's network and sends a waiting instance there. Answers the network it was in before,
       * which the Worker then tells to let it go.
       */
      const admit = Effect.fn(function* (id: string, network: string) {
        const previous = yield* storage.get<string>(`key:${id}`);
        yield* storage.put(`key:${id}`, network);
        if (previous !== network) yield* storage.delete(`invited:${id}`);
        for (const socket of yield* state.getWebSockets(id)) {
          yield* forget(socket);
          socket.serializeAttachment(null);
          yield* send(socket, { _tag: "Joined", network });
          yield* socket.close(4001, "Joined a network");
        }
        return { _tag: "Claimed" as const, id, network, previous: previous === network ? undefined : previous };
      });

      return {
        /** The network `id` belongs to, if any, and the relays every instance must accept. */
        lookup: (id: string) =>
          Effect.gen(function* () {
            const network = yield* storage.get<string>(`key:${id}`);
            const relays = [...(yield* storage.list<RelayInfo>({ prefix: "relay:" })).values()];
            /** The labels of the invite the key joined its network by, if it did. */
            const invited = yield* storage.get<Readonly<Record<string, string>>>(`invited:${id}`);
            return { network, relays, invited };
          }),

        relays: () => Effect.map(storage.list<RelayInfo>({ prefix: "relay:" }), (relays) => [...relays.values()]),

        announceRelay: (relay: RelayInfo) => storage.put(`relay:${relay.id}`, relay),

        /** Puts the instance waiting with `code` into `network`. */
        claim: (code: string, network: string) =>
          Effect.gen(function* () {
            const pending = yield* storage.get<Pending>(`code:${code.toUpperCase()}`);
            if (pending === undefined || pending.expiresAt < Date.now()) return { _tag: "UnknownCode" as const };
            return yield* admit(pending.id, network);
          }),

        /**
         * Keeps an invite by its token's digest, unless its network has `maxInvites` unused ones already; first
         * forgets some that ran out.
         */
        invite: (digest: string, invite: StoredInvite) =>
          Effect.gen(function* () {
            const now = Date.now();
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
         * Puts `id` into `network` with the invite whose token has `digest`, which is gone then. The invite's labels
         * stay with the key, so the network gives them again when the server comes back (`lookup`).
         */
        redeem: (digest: string, id: string, network: string) =>
          Effect.gen(function* () {
            const invite = yield* storage.get<StoredInvite>(`invite:${digest}`);
            if (invite === undefined || invite.network !== network || !(invite.expiresAt > Date.now())) return { _tag: "UnknownInvite" as const };
            const labels = invite.labels ?? {};
            yield* storage.delete([`invite:${digest}`, `networkInvite:${network}:${digest}`, inviteExpiry(invite.expiresAt, digest)]);
            const result = yield* admit(id, network);
            yield* storage.put(`invited:${id}`, labels);
            return { ...result, labels };
          }),

        /** Puts the key `id` into `network`, whether or not its instance waits now. */
        admit: (id: string, network: string) => admit(id, network),

        /** The control channel of an instance without a network (its id checked by the Worker). */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const id = request.headers[proofHeaders.id];
          for (const earlier of yield* state.getWebSockets(id)) {
            yield* forget(earlier);
            yield* earlier.close(4000, "Replaced by a newer connection");
          }
          const [response, socket] = yield* Cloudflare.upgrade({ tags: [id] });
          yield* issue(socket, id);
          return response;
        }),

        /** New codes for the instances whose code ran out; then wakes again for the earliest code left. */
        alarm: () =>
          Effect.gen(function* () {
            const waiting = (yield* state.getWebSockets()).flatMap((socket) => {
              const pending = socket.deserializeAttachment<Pending>();
              return pending === null ? [] : [{ socket, ...pending }];
            });
            const { due, next } = Instances.codesDue(waiting, Date.now());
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
    });
  }),
) {}

/**
 * One network: its instances, what they last reported, and their control channels. Hibernates between
 * reports. An instance is online while its channel is open and spoke within 30 s.
 */
export class Network extends Cloudflare.DurableObject<Network>()(
  "Network",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // Alchemy's two phases: the class sets up once, then returns the Effect each instance runs.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the Durable Object API takes an Effect of an Effect.
    return Effect.sync(() => {
      const storage = state.storage;

      const all = Effect.gen(function* () {
        const stored = yield* storage.list<Instances.Stored>({ prefix: "instance:" });
        const relays = (yield* storage.get<ReadonlyArray<RelayInfo>>("relays")) ?? [];
        const connected = new Set((yield* state.getWebSockets()).flatMap((socket) => socket.deserializeAttachment<string>() ?? []));
        const now = Date.now();
        const granted = yield* storage.list<Readonly<Record<string, string>>>({ prefix: "granted:" });
        return [...stored.values()].map((instance) => Instances.view(instance, connected.has(instance.id), now, relays, granted.get(`granted:${instance.id}`)));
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

      /** Tells the instance on `socket` which bundles it runs, by the labels it said hello with. */
      const offer = Effect.fn(function* (socket: Cloudflare.WebSocket, current: Effect.Success<typeof assigned>) {
        const id = socket.deserializeAttachment<string>();
        const stored = id === null ? undefined : yield* storage.get<Instances.Stored>(`instance:${id}`);
        if (stored === undefined) return;
        const relays = (yield* storage.get<ReadonlyArray<RelayInfo>>("relays")) ?? [];
        const granted = yield* storage.get<Readonly<Record<string, string>>>(`granted:${stored.id}`);
        const { labels } = Instances.view(stored, true, Date.now(), relays, granted);
        yield* send(socket, { _tag: "Bundles", bundles: Revisions.desired(current.assignments, current.revisions, labels, stored.platform) });
      });

      const received = Effect.fn(function* (socket: Cloudflare.WebSocket, text: string) {
        const id = socket.deserializeAttachment<string>();
        if (id === null) return;
        const message = yield* decodeMessage(text);
        const key = `instance:${id}`;
        const earlier = yield* storage.get<Instances.Stored>(key);
        const seen = { load: message.load, addrs: message.addrs, seenAt: Date.now(), ...(message.relay === undefined ? {} : { relay: message.relay }) };
        if (message._tag === "Hello") {
          yield* storage.put(key, { id, labels: message.labels, platform: message.platform, version: message.version, ...seen } satisfies Instances.Stored);
          // Hello says the labels and platform its bundles depend on.
          yield* offer(socket, yield* assigned);
        } else if (earlier !== undefined) {
          const { relay: _, ...kept } = earlier;
          yield* storage.put(key, { ...kept, ...seen } satisfies Instances.Stored);
        }
      });

      return {
        /** Where players typing the network's address go; `undefined` for a network without instances. */
        route: () =>
          Effect.gen(function* () {
            const network = yield* storage.get<string>("name");
            const instances = yield* all;
            if (network === undefined || instances.length === 0) return undefined;
            return { network, instances: Instances.entries(instances) } satisfies Route;
          }),

        select: (selector: LabelSelector.LabelSelector) => Effect.map(all, (instances) => Instances.select(instances, selector)),

        /** Every instance, online or not, for `mk instances`. */
        instances: (selector: LabelSelector.LabelSelector) =>
          Effect.map(all, (instances) => instances.filter((instance) => LabelSelector.matches(selector)(instance.labels))),

        /** Lets go of an instance whose key moved to another network: it is no member, and its channel closes. */
        leave: (id: string) =>
          Effect.gen(function* () {
            yield* storage.delete([`instance:${id}`, `granted:${id}`]);
            for (const socket of yield* state.getWebSockets(id)) {
              socket.serializeAttachment(null);
              yield* socket.close(4001, "Moved to another network");
            }
          }),

        /** The rules by which tokens of other issuers let a key in ([`Identity.trusted`]). */
        rules: () => Effect.map(storage.list<TrustRule>({ prefix: "trust:" }), (rules) => [...rules.values()]),

        /** Adds a rule, replacing the one for the same issuer and subject. */
        trust: (rule: TrustRule) => storage.put(`trust:${rule.issuer} ${rule.subject}`, rule),

        /** Removes the rule for `issuer` and `subject`; whether there was one. */
        distrust: (issuer: string, subject: string) => storage.delete(`trust:${issuer} ${subject}`),

        /**
         * Gives the instance `id` the labels of the rule or invite it joined by, in place of earlier ones, and tells it
         * its bundles again, as they may depend on them.
         */
        grant: (id: string, labels: Readonly<Record<string, string>>) =>
          Effect.gen(function* () {
            if (Object.keys(labels).length === 0) yield* storage.delete(`granted:${id}`);
            else yield* storage.put(`granted:${id}`, labels);
            const current = yield* assigned;
            for (const socket of yield* state.getWebSockets(id)) yield* offer(socket, current);
          }),

        /** The account that owns the network, if one does; networks from before accounts have none. */
        owner: () => storage.get<Player>("owner"),

        /**
         * Marks a network an admin put servers into, so no account takes it (`create`) while nothing else of it is
         * stored yet: keys admitted before their servers first connect.
         */
        use: () => storage.put("used", true),

        /**
         * Makes `player` the owner of a network nobody has: no owner, and nothing of it stored or marked (`use`). Taken otherwise,
         * also by the same player, so a typo never silently picks up an old network.
         */
        create: (player: Player) =>
          Effect.gen(function* () {
            const owner = yield* storage.get<Player>("owner");
            if (owner !== undefined) return false;
            for (const prefix of ["instance:", "trust:", "revision:", "assignment:", "granted:", "used"]) {
              if ((yield* storage.list({ prefix, limit: 1 })).size > 0) return false;
            }
            yield* storage.put("owner", player);
            return true;
          }),

        /**
         * Assigns `revision` to `selector` (normalized), in place of the selector's previous one, and tells every
         * connected instance what it runs now. A revision stored before keeps when it was made and by whom.
         */
        publish: (revision: Revision, selector: string, by: string) =>
          Effect.gen(function* () {
            const kept = (yield* storage.get<Revision>(`revision:${revision.id}`)) ?? revision;
            yield* storage.put({
              [`revision:${revision.id}`]: kept,
              [`assignment:${selector}`]: { selector, revision: revision.id, at: Date.now(), by } satisfies Assignment,
            });
            const current = yield* assigned;
            for (const socket of yield* state.getWebSockets()) yield* offer(socket, current);
            return kept;
          }),

        /** A revision of the network, to assign again. */
        revision: (id: string) => storage.get<Revision>(`revision:${id}`),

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

        /** The ids of the network's instances, which may open streams to each other. */
        members: () => Effect.map(storage.list({ prefix: "instance:" }), (stored) => [...stored.keys()].map((key) => key.slice("instance:".length))),

        /** A control channel (its id checked by the Worker, which also passes the relays). */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const id = request.headers[proofHeaders.id];
          const network = request.headers[networkHeader];
          const relays = yield* Schema.decodeEffect(RelaysJson)(request.headers[relaysHeader] ?? "[]").pipe(Effect.orDie);
          yield* storage.put({ name: network, relays });
          for (const earlier of yield* state.getWebSockets(id)) yield* earlier.close(4000, "Replaced by a newer connection");
          const [response, socket] = yield* Cloudflare.upgrade({ tags: [id] });
          socket.serializeAttachment(id);
          yield* send(socket, { _tag: "Welcome", network });
          return response;
        }),

        webSocketMessage: Effect.fn(function* (socket: Cloudflare.WebSocket, message: string | Uint8Array) {
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);
          yield* received(socket, text).pipe(
            Effect.catch((error) => Effect.logWarning(`A control message was not understood: ${error.message}`)),
          );
        }),

        webSocketClose: Effect.fn(function* (socket: Cloudflare.WebSocket, code: number, reason: string) {
          socket.serializeAttachment(null);
          yield* socket.close(code === 1005 ? 1000 : code, reason);
        }),
      };
    });
  }),
) {}

/** Codes and tokens are random and stored as digests; both on Web Crypto. */
const webCrypto = Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto);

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
    return Effect.sync(() => {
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

      return {
        /** A one-time code for a player a login server vouches for; their name is updated with it. */
        login: (player: Player) =>
          Effect.gen(function* () {
            const code = yield* Accounts.newCode;
            const expiresAt = Date.now() + Accounts.codeLifetime;
            yield* storage.put(`code:${yield* Accounts.digest(Accounts.normalizeCode(code))}`, { account: player, expiresAt });
            const known = yield* storage.get<{ readonly createdAt: number }>(`account:${player.id}`);
            yield* storage.put(`account:${player.id}`, { ...player, createdAt: known?.createdAt ?? Date.now() });
            yield* wakeBy(expiresAt);
            return { code, expiresAt };
          }).pipe(Effect.provide(webCrypto)),

        /** Redeems a code, once, for a session on `device`. */
        start: (code: string, device: string) =>
          Effect.gen(function* () {
            const key = `code:${yield* Accounts.digest(Accounts.normalizeCode(code))}`;
            const pending = yield* storage.get<{ readonly account: Player; readonly expiresAt: number }>(key);
            if (pending === undefined || pending.expiresAt < Date.now()) {
              return refused("This login code is unknown or ran out. Join the hub again for a new one");
            }
            yield* storage.delete(key);
            const { stored, given } = yield* Accounts.start(pending.account, device, Date.now());
            yield* keep(stored);
            return { _tag: "Started" as const, session: given };
          }).pipe(Effect.provide(webCrypto)),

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
            const now = Date.now();
            if (session === undefined || !Accounts.refreshable(session, now)) {
              yield* revoke(id);
              return refused("The session ran out. Log in again");
            }
            const { stored, given } = yield* Accounts.rotate(session, now);
            yield* storage.delete(`access:${session.access}`);
            yield* storage.delete(`refresh:${session.refresh}`);
            yield* storage.put(`rotated:${session.refresh}`, id);
            for (const forgotten of session.rotated.filter((used) => !stored.rotated.includes(used))) yield* storage.delete(`rotated:${forgotten}`);
            yield* keep(stored);
            return { _tag: "Started" as const, session: given };
          }).pipe(Effect.provide(webCrypto)),

        /** The account and session of an access token that still works. */
        authenticate: (token: string) =>
          Effect.gen(function* () {
            const id = yield* storage.get<string>(`access:${yield* Accounts.digest(token)}`);
            const session = id === undefined ? undefined : yield* storage.get<Accounts.Stored>(`session:${id}`);
            if (session === undefined || !Accounts.accessible(session, Date.now())) return undefined;
            return { player: session.account, session: session.id };
          }).pipe(Effect.provide(webCrypto)),

        logout: (id: string) => revoke(id),

        /** Notes that `player` owns `network`, for `mk network list`. */
        own: (player: string, network: string) => storage.put(`owns:${player}:${network}`, true),

        /** The networks `player` owns. */
        owned: (player: string) =>
          Effect.map(storage.list({ prefix: `owns:${player}:` }), (owned) => [...owned.keys()].map((key) => key.slice(`owns:${player}:`.length))),

        /** Forgets the codes and sessions that ran out, and wakes again for the next. */
        alarm: () =>
          Effect.gen(function* () {
            const now = Date.now();
            const later: Array<number> = [];
            for (const [key, code] of yield* storage.list<{ readonly expiresAt: number }>({ prefix: "code:" })) {
              if (code.expiresAt <= now) yield* storage.delete(key);
              else later.push(code.expiresAt);
            }
            for (const session of (yield* storage.list<Accounts.Stored>({ prefix: "session:" })).values()) {
              if (!Accounts.refreshable(session, now)) yield* revoke(session.id);
              else later.push(session.refreshExpiresAt);
            }
            const next = Accounts.nextExpiry(later);
            if (next !== undefined) yield* storage.setAlarm(next);
          }),
      };
    });
  }),
) {}

const hex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

/** The instance id of a request whose proof headers check out: a fresh signature by that key. */
const instanceOf = Effect.fn(function* (request: HttpServerRequest.HttpServerRequest) {
  const id = request.headers[proofHeaders.id] ?? "";
  const at = Number(request.headers[proofHeaders.at]);
  const signature = request.headers[proofHeaders.signature] ?? "";
  if (!/^[0-9a-f]{64}$/.test(id) || !/^[0-9a-f]{128}$/.test(signature) || !(Math.abs(Date.now() - at) < 60_000)) return undefined;
  const valid = yield* Effect.tryPromise(() => crypto.subtle.importKey("raw", hex(id), { name: "Ed25519" }, false, ["verify"])).pipe(
    Effect.flatMap((key) => Effect.tryPromise(() => crypto.subtle.verify({ name: "Ed25519" }, key, hex(signature), new TextEncoder().encode(proof(id, at))))),
    Effect.orElseSucceed(() => false),
  );
  return valid ? id : undefined;
});

const unsigned = "Sign the request with the instance key";

/** The id of the instance that signed the current request, or the 401 that refuses it. */
const signer = Effect.flatMap(HttpServerRequest.HttpServerRequest, instanceOf).pipe(
  Effect.filterOrFail((id) => id !== undefined, () => new Unauthorized({ reason: unsigned })),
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
  fileResponse: () => Effect.die("The registry serves no files"),
  fileWebResponse: () => Effect.die("The registry serves no files"),
});

/**
 * The registry: `RegistryApi` (`packages/network/src/RegistryApi.ts`) and, next to it, `GET /v1/connect`, an
 * instance's control channel, a WebSocket the Worker hands to the instance's `Network` (or, without one,
 * the `Directory`).
 */
export default class Registry extends Cloudflare.Worker<Registry>()(
  "Registry",
  Effect.gen(function* () {
    // Locally on a fixed port for `mk`, the relay and connectors, without a domain and workers.dev.
    // `infra/network.run.ts` deploys it at registry.<domain> per stage.
    const domain = yield* Config.option(Config.String("MINEKUBE_REGISTRY_DOMAIN"));
    return {
      main: import.meta.url,
      workersDev: false,
      dev: { port: 4776, strictPort: true },
      // Deployed, it answers relays, instances and everyone on the internet; the account makes Workers private
      // to the team by default, so Access lets everyone through here. The registry checks every caller itself.
      ...(Option.isSome(domain)
        ? { domain: domain.value, access: { policies: [{ decision: "bypass", include: ["everyone"] }] } }
        : {}),
    };
  }),
  Effect.gen(function* () {
    const directories = yield* Directory;
    // One directory for everything; a stub per request, as the namespace exists only at runtime.
    const directory = () => directories.getByName("directory");
    const networks = yield* Network;
    const bundles = yield* Cloudflare.R2.ReadWriteBucket(BundleBucket);
    const accountStores = yield* AccountStore;
    const accounts = () => accountStores.getByName("accounts");
    // Who runs relays and manages networks: issuers of short-lived tokens, never a static one. Without any, only
    // instances and the issuer routes answer.
    const operators = yield* Config.schema(Schema.fromJsonString(Operators), "MINEKUBE_OPERATORS").pipe(Config.withDefault([]));
    const domain = yield* Config.String("MINEKUBE_NETWORK_DOMAIN").pipe(Config.withDefault("localhost"));

    /** After a key moved: the network it was in lets it go, so it is no longer a member there. */
    const moved = (result: { readonly id: string; readonly previous: string | undefined }) =>
      result.previous === undefined ? Effect.void : networks.getByName(result.previous).leave(result.id);

    /** Lets a request through if an operator with `role` covers its bearer token. */
    const operator = (role: Operator["role"], refusal: string) => {
      const rules = operators.filter((operator) => operator.role === role);
      return <A, E, R>(httpEffect: Effect.Effect<A, E, R>, { credential }: { readonly credential: Redacted.Redacted<string> }) =>
        Identity.trusted(Redacted.value(credential), rules).pipe(
          Effect.mapError(({ reason }) => new Unauthorized({ reason: `${refusal}: ${reason}` })),
          Effect.andThen(httpEffect),
        );
    };

    const middleware = Layer.mergeAll(
      Layer.succeed(SignedByInstance, {
        proof: (httpEffect) => Effect.flatMap(signer, (id) => Effect.provideService(httpEffect, Signer, { id })),
      }),
      Layer.succeed(NetworkMember, {
        proof: (httpEffect) =>
          Effect.gen(function* () {
            const id = yield* signer;
            const { network, relays } = yield* inRuntime(directory().lookup(id));
            if (network === undefined) return yield* new Forbidden({ reason: "This instance belongs to no network yet" });
            return yield* Effect.provideService(httpEffect, Member, { id, network, relays });
          }),
      }),
      Layer.succeed(RelayToken, { bearer: operator("relay", "Relays only") }),
      Layer.succeed(AdminToken, {
        // An account's access token says what it is by its prefix; anything else must be an admin's token.
        bearer: (httpEffect, { credential }) =>
          Redacted.value(credential).startsWith("mka_")
            ? Effect.gen(function* () {
              const account = yield* inRuntime(accounts().authenticate(Redacted.value(credential)));
              if (account === undefined) return yield* new Unauthorized({ reason: "Not signed in, or the access token ran out. Run mk login" });
              return yield* Effect.provideService(httpEffect, Manager, { _tag: "Owner", player: account.player });
            })
            : operator("admin", "Admins only")(Effect.provideService(httpEffect, Manager, { _tag: "Admin" }), { credential }),
      }),
      Layer.succeed(LoginToken, { bearer: operator("login", "Login servers only") }),
      Layer.succeed(AccountToken, {
        bearer: (httpEffect, { credential }) =>
          Effect.gen(function* () {
            const account = yield* inRuntime(accounts().authenticate(Redacted.value(credential)));
            if (account === undefined) return yield* new Unauthorized({ reason: "Not signed in, or the access token ran out. Run mk login" });
            return yield* Effect.provideService(httpEffect, Account, account);
          }),
      }),
      HttpApiMiddleware.layerSchemaErrorTransform(Refusals, (error) => {
        switch (error.kind) {
          // A path that names no network is a path the registry does not serve.
          case "Params":
            return Effect.fail(new NotFound({ reason: "Not found" }));
          case "Query":
          case "Headers":
          case "Payload":
            return Effect.fail(new BadRequest({ reason: error.cause.message }));
          default:
            return Effect.fail(error);
        }
      }),
    );

    const instance = HttpApiBuilder.group(RegistryApi, "instance", (handlers) =>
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
            return { relays: caller.relays.map((relay) => relay.id), instances };
          }))
        .handle("bundle", ({ params }) =>
          Effect.gen(function* () {
            const caller = yield* Member;
            const object = yield* bundles.get(bundleKey(caller.network, params.digest)).pipe(Effect.orDie);
            if (object === null) return yield* new NotFound({ reason: `No bundle ${params.digest} in ${caller.network}` });
            return yield* object.text().pipe(Effect.orDie);
          })));

    const join = HttpApiBuilder.group(RegistryApi, "join", (handlers) =>
      handlers.handle("join", ({ payload }) =>
        Effect.gen(function* () {
          const { id } = yield* Signer;
          const network = networks.getByName(payload.network);
          // A key in the network stays there: a server that restarts shows its used invite, or a token gone stale.
          const known = yield* directory().lookup(id);
          const member = known.network === payload.network;
          const refuse = (reason: string) =>
            member ? Effect.undefined : Effect.fail(new Forbidden({ reason: `Not let into ${payload.network}: ${reason}` }));
          const joined = payload.token.startsWith(invitePrefix)
            ? yield* directory().redeem(yield* Accounts.digest(payload.token).pipe(Effect.provide(webCrypto)), id, payload.network).pipe(
              Effect.filterOrElse((result) => result._tag !== "UnknownInvite", () => refuse("the invite is unknown, used or ran out")),
            )
            : yield* Identity.trusted(payload.token, yield* network.rules()).pipe(
              Effect.matchEffect({
                onFailure: (untrusted) => refuse(untrusted.reason),
                onSuccess: ({ rule }) => Effect.map(directory().admit(id, payload.network), (result) => ({ ...result, labels: rule.labels ?? {} })),
              }),
            );
          if (joined !== undefined) {
            yield* moved(joined);
            yield* network.grant(id, joined.labels);
          } else if (payload.token.startsWith(invitePrefix) && known.invited !== undefined) {
            // Again, in case giving them failed when it joined: the invite is used, its labels are not lost.
            yield* network.grant(id, known.invited);
          }
          return { id, network: payload.network };
        })));

    const relay = HttpApiBuilder.group(RegistryApi, "relay", (handlers) =>
      handlers
        .handle("route", ({ query }) =>
          Effect.gen(function* () {
            const host = query.host.toLowerCase();
            const network = Instances.networkOf(host, domain, query.default);
            const answer = network === undefined ? undefined : yield* networks.getByName(network).route();
            if (answer === undefined) return yield* new NotFound({ reason: `No network for ${host}` });
            return answer;
          }))
        .handle("announce", ({ payload }) => directory().announceRelay(payload)));

    /**
     * Lets the request's manager at `network`: an admin anywhere, an account at the networks it owns. Networks from
     * before accounts have no owner, so only admins manage them.
     */
    const manage = Effect.fn(function* (network: string) {
      const manager = yield* Manager;
      if (manager._tag === "Admin") return manager;
      const owner = yield* networks.getByName(network).owner();
      if (owner?.id !== manager.player.id) return yield* new Forbidden({ reason: `${manager.player.name} does not own ${network}` });
      return manager;
    });

    /**
     * Before an admin lets servers into `network`: marks it, so no account takes it while those servers have not
     * connected yet. An owner's network is taken anyway.
     */
    const used = (manager: typeof Manager.Service, network: string) =>
      manager._tag === "Admin" ? networks.getByName(network).use() : Effect.void;

    /** Stores new bundles of `network` (each once) and returns their revision, not yet assigned. */
    const upload = Effect.fn(function* (network: string, sources: ReadonlyArray<BundleSource>, by: string) {
      if (sources.length === 0) return yield* new BadRequest({ reason: "No bundles to publish" });
      const names = new Set(sources.map(({ name, platform }) => `${platform} ${name}`));
      if (names.size !== sources.length) return yield* new BadRequest({ reason: "Two bundles of one platform have the same name" });
      const stored = yield* Effect.forEach(sources, ({ name, platform, source }) =>
        Effect.gen(function* () {
          const bytes = new TextEncoder().encode(source);
          if (bytes.length > maxBundleBytes) return yield* new BadRequest({ reason: `${name} is larger than ${maxBundleBytes / 1024 / 1024} MB` });
          const digest = yield* Revisions.digest(bytes);
          const key = bundleKey(network, digest);
          if ((yield* bundles.head(key).pipe(Effect.orDie)) === null) yield* bundles.put(key, bytes).pipe(Effect.orDie);
          return { name, platform, digest } satisfies Bundle;
        }));
      return { id: yield* Revisions.id(stored), bundles: Revisions.sorted(stored), createdAt: Date.now(), by } satisfies Revision;
    }, Effect.provide(webCrypto));

    const admin = HttpApiBuilder.group(RegistryApi, "admin", (handlers) =>
      handlers
        .handle("claim", ({ payload }) =>
          Effect.gen(function* () {
            yield* used(yield* manage(payload.network), payload.network);
            const result = yield* directory().claim(payload.code, payload.network);
            if (result._tag === "UnknownCode") return yield* new NotFound({ reason: "No instance waits with this code; it may have expired" });
            yield* moved(result);
            return { id: result.id, network: result.network };
          }))
        .handle("admit", ({ payload }) =>
          Effect.gen(function* () {
            const manager = yield* manage(payload.network);
            // A network's owner runs code on its servers (`mk publish`), so a server joins only by showing something
            // only its operator has: the code it logs (`claim`), an invite, or a token a trust rule covers. A key
            // alone is public, so only admins put one into a network.
            if (manager._tag === "Owner") {
              return yield* new Forbidden({
                reason: "Owners add a server with the code it logs (mk claim), an invite (mk network invite) or a trust rule (mk trust add)",
              });
            }
            yield* used(manager, payload.network);
            const result = yield* directory().admit(payload.id, payload.network);
            yield* moved(result);
            return { id: result.id, network: result.network };
          }))
        .handle("instances", ({ query }) => Effect.andThen(manage(query.network), networks.getByName(query.network).instances(query.selector ?? {})))
        .handle("trust", ({ payload }) => Effect.andThen(manage(payload.network), networks.getByName(payload.network).trust(payload.rule)))
        .handle("rules", ({ query }) => Effect.andThen(manage(query.network), networks.getByName(query.network).rules()))
        .handle("distrust", ({ query }) =>
          Effect.gen(function* () {
            yield* manage(query.network);
            const removed = yield* networks.getByName(query.network).distrust(query.issuer, query.subject);
            if (!removed) return yield* new NotFound({ reason: "No such rule" });
          }))
        .handle("publish", ({ payload }) =>
          Effect.gen(function* () {
            const manager = yield* manage(payload.network);
            const by = manager._tag === "Admin" ? "admin" : manager.player.name;
            const selector = yield* Schema.decodeEffect(LabelSelector.FromString)(payload.selector).pipe(
              Effect.mapError((error) => new BadRequest({ reason: `Invalid selector: ${error.message}` })),
            );
            const network = networks.getByName(payload.network);
            const revision = yield* (payload.revision === undefined
              ? upload(payload.network, payload.bundles ?? [], by)
              : network.revision(payload.revision).pipe(
                Effect.filterOrFail(
                  (revision): revision is Revision => revision !== undefined,
                  () => new NotFound({ reason: `${payload.network} has no revision ${payload.revision}` }),
                ),
              ));
            return yield* network.publish(revision, LabelSelector.format(selector), by);
          }))
        .handle("invite", ({ payload }) =>
          Effect.gen(function* () {
            yield* used(yield* manage(payload.network), payload.network);
            const token = yield* Accounts.newToken("mki");
            const expiresAt = Date.now() + (payload.lifetime === undefined ? inviteLifetime : payload.lifetime * 1000);
            const kept = yield* directory().invite(yield* Accounts.digest(token), { network: payload.network, expiresAt, ...(payload.labels === undefined ? {} : { labels: payload.labels }) });
            if (kept?._tag === "TooManyInvites") {
              return yield* new Forbidden({ reason: `${payload.network} has ${kept.max} unused invites; use them or wait until they run out` });
            }
            return { network: payload.network, token, expiresAt };
          }).pipe(Effect.provide(webCrypto)))
        .handle("revisions", ({ query }) => Effect.andThen(manage(query.network), networks.getByName(query.network).revisions())));

    const issuer = HttpApiBuilder.group(RegistryApi, "issuer", (handlers) =>
      handlers
        // The issuer is the origin the caller reached the registry at.
        .handle("discovery", ({ request, params }) =>
          Effect.succeed(Identity.discovery(Identity.issuerOf(new URL(request.originalUrl).origin, params.network))))
        .handle("jwks", ({ params }) =>
          Effect.map(networks.getByName(params.network).members(), (members) => ({ keys: members.map(Identity.memberKey) }))));

    const login = HttpApiBuilder.group(RegistryApi, "login", (handlers) => handlers.handle("login", ({ payload }) => accounts().login(payload)));

    /** A started session, or the reason it was refused. */
    const started = (result: { readonly _tag: "Started"; readonly session: Session } | { readonly _tag: "Refused"; readonly reason: string }) =>
      result._tag === "Started" ? Effect.succeed(result.session) : Effect.fail(new Unauthorized({ reason: result.reason }));

    const session = HttpApiBuilder.group(RegistryApi, "session", (handlers) =>
      handlers
        .handle("start", ({ payload }) => Effect.flatMap(accounts().start(payload.code, payload.device), started))
        .handle("refresh", ({ payload }) => Effect.flatMap(accounts().refresh(payload.refresh), started)));

    const account = HttpApiBuilder.group(RegistryApi, "account", (handlers) =>
      handlers
        .handle("me", () => Effect.map(Account, ({ player }) => player))
        .handle("create", ({ payload }) =>
          Effect.gen(function* () {
            const { player } = yield* Account;
            if (reservedNetworks.has(payload.network)) return yield* new Forbidden({ reason: `${payload.network} is kept for Minekube; choose another name` });
            if (!(yield* networks.getByName(payload.network).create(player))) {
              return yield* new Forbidden({ reason: `${payload.network} is taken; choose another name` });
            }
            yield* accounts().own(player.id, payload.network);
            return { network: payload.network, owner: player };
          }))
        .handle("networks", () => Effect.flatMap(Account, ({ player }) => accounts().owned(player.id)))
        .handle("logout", () => Effect.flatMap(Account, ({ session }) => accounts().logout(session))));

    /** An instance's control channel: to its network, or to the directory while it belongs to none. */
    const connect = HttpRouter.add("GET", "/v1/connect", (request) =>
      Effect.gen(function* () {
        if (request.headers.upgrade?.toLowerCase() !== "websocket") return text(426, "Expected a WebSocket");
        const id = yield* instanceOf(request);
        if (id === undefined) return text(401, unsigned);
        const { network, relays } = yield* directory().lookup(id);
        if (network === undefined) return yield* directory().fetch(request);
        const headers = { ...request.headers, [networkHeader]: network, [relaysHeader]: JSON.stringify(relays) };
        return yield* networks.getByName(network).fetch(request.modify({ headers }));
      }));

    const routes = yield* HttpApiBuilder.layer(RegistryApi).pipe(
      Layer.merge(connect),
      Layer.provide([instance, join, relay, admin, issuer, login, session, account]),
      Layer.provide(middleware),
      Layer.provide([Etag.layer, platform, Path.layer]),
      HttpRouter.toHttpEffect,
    );

    return {
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Alchemy's MainRpc index signature types every member's error as `any`; this one fails with HttpServerError.
      fetch: routes.pipe(
        // Plain text for paths the registry does not serve, as for every other refusal.
        Effect.catchReason("HttpServerError", "RouteNotFound", (_, error) =>
          Effect.succeed(
            new URL(error.request.url, "http://registry").pathname === "/v1/trust"
              ? text(405, "Use POST, GET or DELETE")
              : text(404, "Not found"),
          )),
      ),
    };
  }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
) {}
