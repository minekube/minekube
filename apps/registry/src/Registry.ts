import * as Cloudflare from "@alchemy.run/cloudflare";
import * as LabelSelector from "@minekube/network/LabelSelector";
import {
  Admission,
  ClaimRequest,
  FromConnector,
  FromRegistry,
  type Instance,
  JoinRequest,
  NetworkName,
  type Peers,
  proof,
  proofHeaders,
  RelayInfo,
  type Route,
  type TrustRule,
  TrustRequest,
} from "@minekube/network/Registry";
import { Config, Effect, Redacted, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Identity from "./Identity.ts";
import * as Instances from "./Instances.ts";

// The registry: which instance belongs to which network, and how to reach the instances of a network.
// See docs/connector.md. The Worker holds no state and checks who is asking; each Durable Object owns its
// state alone, and the Worker calls each one directly, never one object through another.

const encodeMessage = Schema.encodeSync(Schema.fromJsonString(FromRegistry));
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(FromConnector));
const send = (socket: Cloudflare.WebSocket, message: FromRegistry) => socket.send(encodeMessage(message));

/** How long a claim code is good for; a new one follows. */
const codeLifetime = 15 * 60_000;

/** The header the Worker passes a checked instance id in, and the network's relays to `Network`. */
const relaysHeader = "x-minekube-relays";
const networkHeader = "x-minekube-network";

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

    return Effect.gen(function* () {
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
            return { network, relays };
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

        /** Puts the key `id` into `network`, whether or not its instance waits now. */
        admit: (id: string, network: string) => admit(id, network),

        /** The control channel of an instance without a network (its id checked by the Worker). */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const id = request.headers[proofHeaders.id]!;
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

    return Effect.gen(function* () {
      const storage = state.storage;

      const all = Effect.gen(function* () {
        const stored = yield* storage.list<Instances.Stored>({ prefix: "instance:" });
        const relays = (yield* storage.get<ReadonlyArray<RelayInfo>>("relays")) ?? [];
        const connected = new Set((yield* state.getWebSockets()).flatMap((socket) => socket.deserializeAttachment<string>() ?? []));
        const now = Date.now();
        return [...stored.values()].map((instance) => Instances.view(instance, connected.has(instance.id), now, relays));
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
            yield* storage.delete(`instance:${id}`);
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

        /** The ids of the network's instances, which may open streams to each other. */
        members: () => Effect.map(storage.list({ prefix: "instance:" }), (stored) => [...stored.keys()].map((key) => key.slice("instance:".length))),

        /** A control channel (its id checked by the Worker, which also passes the relays). */
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const id = request.headers[proofHeaders.id]!;
          const network = request.headers[networkHeader]!;
          yield* storage.put({ name: network, relays: JSON.parse(request.headers[relaysHeader] ?? "[]") as ReadonlyArray<RelayInfo> });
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

const hex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

/** The instance id of a request whose proof headers check out: a fresh signature by that key. */
const instanceOf = Effect.fn(function* (request: HttpServerRequest.HttpServerRequest) {
  const id = request.headers[proofHeaders.id] ?? "";
  const at = Number(request.headers[proofHeaders.at]);
  const signature = request.headers[proofHeaders.signature] ?? "";
  if (!/^[0-9a-f]{64}$/.test(id) || !/^[0-9a-f]{128}$/.test(signature) || !(Math.abs(Date.now() - at) < 60_000)) return undefined;
  const valid = yield* Effect.tryPromise(async () => {
    const key = await crypto.subtle.importKey("raw", hex(id), { name: "Ed25519" }, false, ["verify"]);
    return crypto.subtle.verify({ name: "Ed25519" }, key, hex(signature), new TextEncoder().encode(proof(id, at)));
  }).pipe(Effect.orElseSucceed(() => false));
  return valid ? id : undefined;
});

const bearer = (request: HttpServerRequest.HttpServerRequest, token: Redacted.Redacted<string>) =>
  request.headers.authorization === `Bearer ${Redacted.value(token)}`;

const text = (status: number, body: string) => HttpServerResponse.text(body, { status });

/** `/n/<network>/<rest>`: a network's OpenID issuer. */
const issuerPath = /^\/n\/([^/]+)\/(\.well-known\/openid-configuration|jwks)$/u;
const isNetworkName = Schema.is(NetworkName);

const selectorOf = (url: URL) => LabelSelector.parse(url.searchParams.get("selector") ?? "");

/**
 * The registry's API. Instances sign their requests with their key (`proofHeaders`); relays and `mk`
 * use bearer tokens (`MINEKUBE_RELAY_TOKEN`, and for now `MINEKUBE_DEV_TOKEN` in place of a login).
 *
 * - `GET /v1/connect`: an instance's control channel (WebSocket).
 * - `GET /v1/select?selector=…`, `GET /v1/peers`: for instances, within their own network.
 * - `GET /v1/route?host=…[&default=…]`, `POST /v1/relays`: for relays.
 * - `POST /v1/claims`, `POST /v1/admissions`, `GET /v1/instances?network=…[&selector=…]`: for `mk`.
 * - `POST /v1/joins`: an instance shows a token another issuer gave it, and a trust rule lets its key in.
 * - `POST`, `GET`, `DELETE /v1/trust`: a network's trust rules, for `mk trust`.
 * - `GET /n/<network>/.well-known/openid-configuration`, `GET /n/<network>/jwks`: the network as an
 *   OpenID issuer, for anyone: its key set holds its instances' keys.
 */
export default class Registry extends Cloudflare.Worker<Registry>()(
  "Registry",
  {
    main: import.meta.url,
    // Not deployed yet: no domain and no workers.dev. Locally on a fixed port for `mk`, the relay and connectors.
    workersDev: false,
    dev: { port: 4776, strictPort: true },
  },
  Effect.gen(function* () {
    const directories = yield* Directory;
    // One directory for everything; a stub per request, as the namespace exists only at runtime.
    const directory = () => directories.getByName("directory");
    const networks = yield* Network;
    const relayToken = yield* Config.Redacted("MINEKUBE_RELAY_TOKEN");
    const devToken = yield* Config.Redacted("MINEKUBE_DEV_TOKEN");
    const domain = yield* Config.String("MINEKUBE_NETWORK_DOMAIN").pipe(Config.withDefault("localhost"));

    /** After a key moved: the network it was in lets it go, so it is no longer a member there. */
    const moved = (result: { readonly id: string; readonly previous: string | undefined }) =>
      result.previous === undefined ? Effect.void : networks.getByName(result.previous).leave(result.id);

    /** The network of a request signed by an instance, or the response that refuses it. */
    const member = Effect.fn(function* (request: HttpServerRequest.HttpServerRequest) {
      const id = yield* instanceOf(request);
      if (id === undefined) return { refused: text(401, "Sign the request with the instance key") } as const;
      const { network, relays } = yield* directory().lookup(id);
      if (network === undefined) return { refused: text(403, "This instance belongs to no network yet") } as const;
      return { id, network, relays } as const;
    });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://registry");
        const route = `${request.method} ${url.pathname}`;

        const issued = request.method === "GET" ? issuerPath.exec(url.pathname) : null;
        if (issued !== null) {
          const network = issued[1]!;
          if (!isNetworkName(network)) return text(404, "Not found");
          if (issued[2] === "jwks") {
            const members = yield* networks.getByName(network).members();
            return HttpServerResponse.jsonUnsafe({ keys: members.map(Identity.memberKey) }, { headers: { "cache-control": "max-age=60" } });
          }
          return HttpServerResponse.jsonUnsafe(Identity.discovery(Identity.issuerOf(new URL(request.originalUrl).origin, network)), { headers: { "cache-control": "max-age=3600" } });
        }

        if (route === "GET /v1/connect") {
          if (request.headers.upgrade?.toLowerCase() !== "websocket") return text(426, "Expected a WebSocket");
          const id = yield* instanceOf(request);
          if (id === undefined) return text(401, "Sign the request with the instance key");
          const { network, relays } = yield* directory().lookup(id);
          if (network === undefined) return yield* directory().fetch(request);
          const headers = { ...request.headers, [networkHeader]: network, [relaysHeader]: JSON.stringify(relays) };
          return yield* networks.getByName(network).fetch(request.modify({ headers }));
        }

        if (route === "GET /v1/select") {
          const caller = yield* member(request);
          if ("refused" in caller) return caller.refused;
          const selector = yield* Effect.result(selectorOf(url));
          if (selector._tag === "Failure") return text(400, selector.failure.message);
          return HttpServerResponse.jsonUnsafe(yield* networks.getByName(caller.network).select(selector.success));
        }

        if (route === "GET /v1/peers") {
          const caller = yield* member(request);
          if ("refused" in caller) return caller.refused;
          const instances = yield* networks.getByName(caller.network).members();
          return HttpServerResponse.jsonUnsafe({ relays: caller.relays.map((relay) => relay.id), instances } satisfies Peers);
        }

        if (route === "GET /v1/route") {
          if (!bearer(request, relayToken)) return text(401, "Relays only");
          const host = (url.searchParams.get("host") ?? "").toLowerCase();
          const network = Instances.networkOf(host, domain, url.searchParams.get("default") ?? undefined);
          const answer = network === undefined ? undefined : yield* networks.getByName(network).route();
          return answer === undefined ? text(404, `No network for ${host}`) : HttpServerResponse.jsonUnsafe(answer);
        }

        if (route === "POST /v1/relays") {
          if (!bearer(request, relayToken)) return text(401, "Relays only");
          const relay = yield* Effect.result(HttpServerRequest.schemaBodyJson(RelayInfo));
          if (relay._tag === "Failure") return text(400, String(relay.failure));
          yield* directory().announceRelay(relay.success);
          return HttpServerResponse.empty({ status: 204 });
        }

        if (route === "POST /v1/claims") {
          if (!bearer(request, devToken)) return text(401, "Needs the dev token");
          const claim = yield* Effect.result(HttpServerRequest.schemaBodyJson(ClaimRequest));
          if (claim._tag === "Failure") return text(400, String(claim.failure));
          const result = yield* directory().claim(claim.success.code, claim.success.network);
          if (result._tag === "UnknownCode") return text(404, "No instance waits with this code; it may have expired");
          yield* moved(result);
          return HttpServerResponse.jsonUnsafe({ id: result.id, network: result.network });
        }

        if (route === "POST /v1/admissions") {
          if (!bearer(request, devToken)) return text(401, "Needs the dev token");
          const admission = yield* Effect.result(HttpServerRequest.schemaBodyJson(Admission));
          if (admission._tag === "Failure") return text(400, String(admission.failure));
          const result = yield* directory().admit(admission.success.id, admission.success.network);
          yield* moved(result);
          return HttpServerResponse.jsonUnsafe({ id: result.id, network: result.network });
        }

        if (route === "POST /v1/joins") {
          const id = yield* instanceOf(request);
          if (id === undefined) return text(401, "Sign the request with the instance key");
          const join = yield* Effect.result(HttpServerRequest.schemaBodyJson(JoinRequest));
          if (join._tag === "Failure") return text(400, String(join.failure));
          const rules = yield* networks.getByName(join.success.network).rules();
          const trusted = yield* Effect.result(Identity.trusted(join.success.token, rules));
          if (trusted._tag === "Failure") return text(403, `Not let into ${join.success.network}: ${trusted.failure.reason}`);
          const result = yield* directory().admit(id, join.success.network);
          yield* moved(result);
          return HttpServerResponse.jsonUnsafe({ id: result.id, network: result.network });
        }

        if (url.pathname === "/v1/trust") {
          if (!bearer(request, devToken)) return text(401, "Needs the dev token");
          if (request.method === "POST") {
            const trust = yield* Effect.result(HttpServerRequest.schemaBodyJson(TrustRequest));
            if (trust._tag === "Failure") return text(400, String(trust.failure));
            yield* networks.getByName(trust.success.network).trust(trust.success.rule);
            return HttpServerResponse.empty({ status: 204 });
          }
          const network = url.searchParams.get("network") ?? "";
          if (!isNetworkName(network)) return text(400, "Name a network");
          if (request.method === "GET") return HttpServerResponse.jsonUnsafe(yield* networks.getByName(network).rules());
          if (request.method === "DELETE") {
            const removed = yield* networks.getByName(network).distrust(url.searchParams.get("issuer") ?? "", url.searchParams.get("subject") ?? "");
            return removed ? HttpServerResponse.empty({ status: 204 }) : text(404, "No such rule");
          }
          return text(405, "Use POST, GET or DELETE");
        }

        if (route === "GET /v1/instances") {
          if (!bearer(request, devToken)) return text(401, "Needs the dev token");
          const network = url.searchParams.get("network") ?? "";
          const selector = yield* Effect.result(selectorOf(url));
          if (selector._tag === "Failure") return text(400, selector.failure.message);
          const instances: ReadonlyArray<Instance> = yield* networks.getByName(network).instances(selector.success);
          return HttpServerResponse.jsonUnsafe(instances);
        }

        return text(404, "Not found");
      }),
    };
  }),
) {}
