/**
 * Who is a member of a network, against a local registry of its own (workerd, on a port of its own). Members are
 * instances as a connector is one: an Ed25519 key that signs its requests, and a control channel that says hello and
 * connects again at once when the registry closes it. Each check reads the network's key set, which backends verify
 * tokens against, so what it lists is what a backend trusts.
 */
import { BunServices } from "@effect/platform-bun";
import { proof, proofHeaders } from "@minekube/network/Registry";
import { RegistryApi } from "@minekube/network/RegistryApi";
import { describe, expect, test } from "bun:test";
import { Array, Clock, ConfigProvider, Effect, FileSystem, Layer, Order, Path, Random, Schedule, Schema, Scope, Stream, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { api, localRegistry } from "./registry.ts";

/** A port nothing listens on now, for the test's own registry. */
const freePort = Effect.sync(() => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  const { port } = listener;
  listener.stop(true);
  return port;
});

const hex = (bytes: Uint8Array) => Array.join(Array.map(Array.fromIterable(bytes), (byte) => String.padStart(byte.toString(16), 2, "0")), "");

/** Why the registry refused: the reason it gave, or what failed. */
const refusal = (error: { readonly _tag: string }) => ("reason" in error && typeof error.reason === "string" ? error.reason : error._tag);

const KeySet = Schema.Struct({ keys: Schema.Array(Schema.Struct({ kid: Schema.String })) });

const Message = Schema.Struct({ _tag: Schema.String, network: Schema.optionalKey(Schema.String), labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) });
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message));

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** Until `check` holds, for at most 10 seconds. */
const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (value: A) => boolean, reason: string) =>
  effect.pipe(
    Effect.filterOrFail(check, () => Waiting.make({ reason })),
    Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
  );

/** What the registry said on an instance's control channel, over all its connections. */
interface Channel {
  readonly messages: Array<typeof Message.Type>;
}

/** An instance: a key, requests signed with it, and a control channel that connects again whenever it closes. */
const instance = (registry: string) =>
  Effect.gen(function* () {
    const pair = yield* Effect.promise(() => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    const raw = yield* Effect.promise(() => crypto.subtle.exportKey("raw", pair.publicKey));
    const id = hex(new Uint8Array(raw));
    const signed = Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const signature = yield* Effect.promise(() => crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(proof(id, at))));
      return { [proofHeaders.id]: id, [proofHeaders.at]: `${at}`, [proofHeaders.signature]: hex(new Uint8Array(signature)) };
    });
    const client = yield* HttpApiClient.make(RegistryApi, {
      baseUrl: registry,
      transformClient: HttpClient.mapRequestEffect((request) => Effect.map(signed, (headers) => HttpClientRequest.setHeaders(request, headers))),
    });
    const channel: Channel = { messages: [] };
    /** One connection: says hello, and ends when the registry closes it. */
    const connection = Effect.flatMap(signed, (headers) =>
      Effect.callback<void>((resume) => {
        // Bun's WebSocket takes headers, as a connector sends them; the DOM's type, which wins here, knows only protocols.
        const options: Bun.WebSocketOptions = { headers };
        const socket: WebSocket = Reflect.construct(WebSocket, [`${String.replace(/^http/u, "ws")(registry)}/v1/connect`, options]);
        socket.addEventListener("open", () => {
          socket.send(`{"_tag":"Hello","labels":{},"platform":"paper","version":"test","load":{"ready":true,"players":0,"maxPlayers":0},"addrs":[]}`);
        });
        socket.addEventListener("message", (event) => {
          const decoded = decodeMessage(globalThis.String(event.data));
          if (decoded._tag === "Some") channel.messages.push(decoded.value);
        });
        socket.addEventListener("close", () => resume(Effect.void));
        return Effect.sync(() => socket.close());
      }));
    /** The control channel, open until the scope closes: connects again at once when it closes, as a connector does. */
    const stay = Effect.forkScoped(Effect.forever(connection));
    /** A token of `issuer` with this key, as its connector makes them: `sub` and `kid` its id. */
    const token = (issuer: string, audience: string, subject = id) =>
      Effect.promise(() =>
        new SignJWT({}).setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: id }).setIssuer(issuer).setSubject(subject).setAudience(audience)
          .setIssuedAt().setExpirationTime("5m").sign(pair.privateKey));
    /** The network the registry last welcomed it to, or "unclaimed" when it waits for a code since. */
    const where = Effect.sync(() => {
      const last = Array.findLast(channel.messages, (message) => message._tag === "Welcome" || message._tag === "Unclaimed");
      return last._tag === "None" ? "none" : last.value._tag === "Unclaimed" ? "unclaimed" : (last.value.network ?? "none");
    });
    /** The status of a signed `GET` of `path`, as the connector reads it. */
    const status = (path: string) =>
      Effect.flatMap(signed, (headers) =>
        Effect.flatMap(HttpClient.HttpClient, (http) => http.execute(HttpClientRequest.setHeaders(HttpClientRequest.get(`${registry}${path}`), headers)))).pipe(
          Effect.map((response) => response.status),
          Effect.orDie,
        );
    return { id, client, channel, stay, token, where, status };
  });

type Instance = Effect.Success<ReturnType<typeof instance>>;

/** A Kubernetes-like issuer the registry cannot reach: a key, and tokens for service accounts. */
const cluster = Effect.gen(function* () {
  const keys = yield* Effect.promise(() => generateKeyPair("EdDSA", { extractable: true }));
  const jwk = yield* Effect.promise(() => exportJWK(keys.publicKey));
  const issuer = "https://cluster.example";
  const token = (subject: string) =>
    Effect.promise(() =>
      new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "cluster" }).setIssuer(issuer).setSubject(subject).setAudience("minekube")
        .setIssuedAt().setExpirationTime("10m").sign(keys.privateKey));
  return { issuer, jwks: { keys: [{ ...jwk, kid: "cluster", alg: "EdDSA", use: "sig" }] }, token };
});

const services = Layer.mergeAll(
  FetchHttpClient.layer,
  Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
);

/** A registry of the test's own, its admin (mk), `mk` itself, and the key sets it publishes. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  const port = yield* freePort;
  // mk is the local registry's admin, with a key of its own in this home.
  const asMk = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })));
  const registry = yield* asMk(localRegistry(path.join(home, "registry.log"), port));
  const admin = yield* asMk(api(registry));
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const keysOf = (network: string) =>
    http.get(`${registry}/n/${network}/jwks`).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(KeySet)),
      Effect.map((set) => Array.map(set.keys, (key) => key.kid)),
    );
  /** The network's key set once it lists (or no longer lists) `id`. */
  const until = (network: string, id: string, listed: boolean) =>
    eventually(keysOf(network), (kids) => kids.includes(id) === listed, `${network} ${listed ? "lacks" : "still lists"} ${id}`);
  const mk = (...args: ReadonlyArray<string>) =>
    Effect.scoped(Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const env = { MINEKUBE_HOME: home, MINEKUBE_REGISTRY: registry };
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [`${import.meta.dir}/cli.ts`, ...args], { env, extendEnv: true, stdin: "ignore" }));
      const output = yield* Stream.mkString(Stream.decodeText(handle.all));
      const code: number = yield* handle.exitCode;
      return { code, output };
    }));
  const invited = (member: Instance, network: string, labels?: Record<string, string>) =>
    Effect.flatMap(
      admin.admin.invite({ payload: { network, lifetime: 3600, ...(labels === undefined ? {} : { labels }) } }),
      (invite) => member.client.join.join({ payload: { network, token: invite.token } }),
    );
  // The local registry keeps its state between runs, so each test's networks are its own.
  const run = (yield* Random.nextIntBetween(0, 2 ** 40)).toString(36);
  const alpha = `alpha-${run}`;
  const beta = `beta-${run}`;
  const gamma = `gamma-${run}`;
  return { registry, admin, keysOf, until, mk, invited, alpha, beta, gamma };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner | Signature.Signature>) =>
  Effect.runPromise(effect.pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    Effect.provide([services, BunServices.layer]),
  ));

describe("network membership", () => {
  test("a removed trust rule takes the servers it let in, and they stay out however fast they reconnect", () =>
    run(Effect.gen(function* () {
      const { registry, admin, keysOf, beta } = yield* setup;
      const environment = yield* cluster;
      yield* admin.admin.trust({
        payload: { network: beta, rule: { issuer: environment.issuer, audience: "minekube", subject: "system:serviceaccount:games:", match: "prefix", jwks: environment.jwks } },
      });
      // Many servers, each joined by its service account and connected, connecting again at once when closed.
      const servers = yield* Effect.forEach(Array.range(1, 40), (n) =>
        Effect.gen(function* () {
          const server = yield* instance(registry);
          const token = yield* environment.token(`system:serviceaccount:games:server-${n}`);
          yield* server.client.join.join({ payload: { network: beta, token } });
          yield* server.stay;
          return server;
        }), { concurrency: 8 });
      yield* eventually(keysOf(beta), (kids) => Array.every(servers, (server) => kids.includes(server.id)), "not all servers are in beta yet");

      yield* admin.admin.distrust({ query: { network: beta, issuer: environment.issuer, subject: "system:serviceaccount:games:" } });
      // They reconnected many times by now; not one is back.
      yield* Effect.sleep("3 seconds");
      const kids = yield* keysOf(beta);
      expect(Array.filter(servers, (server) => kids.includes(server.id)).length).toBe(0);
      const listed = yield* admin.admin.instances({ query: { network: beta } });
      expect(listed.length).toBe(0);
      // Each waits for a network again, with a code.
      const places = yield* Effect.forEach(servers, (server) => server.where, { concurrency: 1 });
      expect(Array.dedupe(places)).toEqual(["unclaimed"]);
      // Asked again, there is nothing left to remove.
      const again = yield* Effect.flip(admin.admin.distrust({ query: { network: beta, issuer: environment.issuer, subject: "system:serviceaccount:games:" } }));
      expect(again._tag).toBe("NotFound");
    })), 180_000);

  test("a key that moves between networks is a member of the one it joined last, with that one's labels", () =>
    run(Effect.gen(function* () {
      const { registry, keysOf, until, invited, alpha, beta } = yield* setup;
      const server = yield* instance(registry);
      yield* server.stay;
      yield* invited(server, alpha, { from: "alpha" });
      yield* eventually(server.where, (where) => where === alpha, "not in alpha");
      yield* invited(server, beta, { from: "beta" });
      yield* eventually(server.where, (where) => where === beta, "not in beta");
      yield* invited(server, alpha, { from: "alpha-again" });
      yield* eventually(server.where, (where) => where === alpha, "not back in alpha");
      yield* until(alpha, server.id, true);
      yield* until(beta, server.id, false);
      // Joining again where it is changes nothing but the labels: still in alpha, with the labels of the last invite,
      // and nothing of beta comes back late.
      for (let round = 0; round < 3; round++) {
        yield* invited(server, alpha, { from: "alpha-again" });
      }
      yield* Effect.sleep("500 millis");
      const where = yield* server.where;
      expect(where).toBe(alpha);
      const welcome = Array.findLast(server.channel.messages, (message) => message._tag === "Welcome");
      expect(welcome._tag === "Some" ? welcome.value.labels : undefined).toEqual({ from: "alpha-again" });
      const inBeta = yield* keysOf(beta);
      expect(inBeta.includes(server.id)).toBe(false);

      // Joining two networks at once still ends in one of them, the one the channel is in; a join another one overtook
      // is refused, and says so.
      for (let round = 0; round < 5; round++) {
        const joins = yield* Effect.all([Effect.result(invited(server, alpha)), Effect.result(invited(server, beta))], { concurrency: 2 });
        for (const join of joins) {
          if (join._tag === "Failure") expect(join.failure.pipe(refusal)).toContain("another join of this server came at the same time");
        }
        expect(Array.some(joins, (join) => join._tag === "Success")).toBe(true);
        const [inAlpha, inBeta] = yield* Effect.all([keysOf(alpha), keysOf(beta)], { concurrency: 2 });
        const listed = Array.filter([inAlpha.includes(server.id) ? alpha : "", inBeta.includes(server.id) ? beta : ""], (name) => name !== "");
        expect(listed.length).toBe(1);
        yield* eventually(server.where, (where) => where === listed[0], `the channel is not in ${listed[0]}`);
      }
    })), 180_000);

  test("an owner removes a server, by the start of its id; one a rule still covers comes back, and mk says so", () =>
    run(Effect.gen(function* () {
      const { registry, admin, keysOf, until, mk, invited, alpha, gamma } = yield* setup;
      const lobby = yield* instance(registry);
      yield* invited(lobby, alpha);
      yield* lobby.stay;
      yield* until(alpha, lobby.id, true);
      const listed = yield* mk("instances", "--network", alpha);
      expect(listed.output).toContain(String.slice(lobby.id, 0, 12));
      const removed = yield* mk("instances", "remove", String.slice(lobby.id, 0, 12), "--network", alpha);
      expect(removed).toEqual({ code: 0, output: `${String.slice(lobby.id, 0, 12)} is out of ${alpha} and waits for a network again. Backends that cache ${alpha}'s key set, as jose's createRemoteJWKSet does for 10 minutes, accept its tokens until they read it again\n` });
      yield* until(alpha, lobby.id, false);
      yield* eventually(lobby.where, (where) => where === "unclaimed", "it does not wait for a network");
      const again = yield* Effect.flip(admin.admin.remove({ query: { network: alpha, id: lobby.id } }));
      expect(again._tag).toBe("NotFound");

      // The invite it joined with is used up: it does not let the removed server in again.
      const kept = yield* instance(registry);
      const invite = yield* admin.admin.invite({ payload: { network: alpha, lifetime: 3600 } });
      yield* kept.client.join.join({ payload: { network: alpha, token: invite.token } });
      // While it is a member, showing it again changes nothing, as a server that restarts does.
      yield* kept.client.join.join({ payload: { network: alpha, token: invite.token } });
      yield* admin.admin.remove({ query: { network: alpha, id: kept.id } });
      const rejoined = yield* Effect.flip(kept.client.join.join({ payload: { network: alpha, token: invite.token } }));
      expect(rejoined._tag).toBe("Forbidden");
      expect(rejoined.pipe(refusal)).toContain("the invite is unknown, used or ran out");
      expect((yield* keysOf(alpha)).includes(kept.id)).toBe(false);
      // An empty prefix names no instance, even when there is only one.
      const other = yield* instance(registry);
      yield* invited(other, gamma);
      const empty = yield* mk("instances", "remove", "", "--network", gamma);
      expect(empty.code).not.toBe(0);
      expect((yield* keysOf(gamma)).includes(other.id)).toBe(true);

      // Removed before it ever connected: it waits for a network when it does.
      const late = yield* instance(registry);
      yield* invited(late, alpha);
      yield* admin.admin.remove({ query: { network: alpha, id: late.id } });
      yield* late.stay;
      yield* eventually(late.where, (where) => where === "unclaimed", "it does not wait for a network");

      // A server a rule let in: removing it warns that the rule lets it in again.
      const environment = yield* cluster;
      yield* admin.admin.trust({ payload: { network: alpha, rule: { issuer: environment.issuer, audience: "minekube", subject: "system:serviceaccount:games:arena", match: "exact", jwks: environment.jwks } } });
      const arena = yield* instance(registry);
      yield* arena.client.join.join({ payload: { network: alpha, token: yield* environment.token("system:serviceaccount:games:arena") } });
      const warned = yield* mk("instances", "remove", arena.id, "--network", alpha);
      expect(warned.code).toBe(0);
      expect(warned.output).toContain(`mk trust remove --network ${alpha} --issuer https://cluster.example --subject system:serviceaccount:games:arena`);
    })), 180_000);

  test("mk instances lists every member, also those that never connected, and only members read the network", () =>
    run(Effect.gen(function* () {
      const { registry, admin, keysOf, invited, alpha, beta } = yield* setup;
      const servers = yield* Effect.forEach(Array.range(1, 5), () => Effect.tap(instance(registry), (server) => invited(server, alpha)), { concurrency: 5 });
      const listed = yield* admin.admin.instances({ query: { network: alpha } });
      const kids = yield* keysOf(alpha);
      expect(Array.sort(Array.map(listed, (instance) => instance.id), Order.String)).toEqual(Array.sort(kids, Order.String));
      expect(kids.length).toBe(5);
      // A member reads its network's instances and peers; a server that was one does not.
      const [first] = servers;
      if (first === undefined) return;
      const peers = yield* first.client.instance.peers();
      expect(peers.instances.length).toBe(5);
      yield* admin.admin.remove({ query: { network: alpha, id: first.id } });
      const refused = yield* Effect.flip(first.client.instance.peers());
      expect(refused._tag).toBe("Forbidden");
      const selected = yield* Effect.flip(first.client.instance.select({ query: {} }));
      expect(selected._tag).toBe("Forbidden");
      // A refusal, never a registry that says nothing (5xx, 429): the connector's last answer stands in only for
      // that (`stands_in` in packages/connector), so a removed server stops forwarding and admitting at once.
      const statuses = yield* Effect.all([first.status("/v1/peers"), first.status("/v1/select")], { concurrency: 2 });
      expect(statuses).toEqual([403, 403]);
      void beta;
    })), 180_000);

  test("under racing removals, joins and rule changes, a key is in at most one key set, and reads its network only while it is in it", () =>
    run(Effect.gen(function* () {
      const { registry, admin, keysOf, alpha, beta } = yield* setup;
      const environment = yield* cluster;
      /** In which key sets the server is, and whether it may read a network as a member. */
      const state = (server: Instance) =>
        Effect.gen(function* () {
          const [a, b] = yield* Effect.all([keysOf(alpha), keysOf(beta)], { concurrency: 2 });
          const sets = Array.filter([a.includes(server.id), b.includes(server.id)], (listed) => listed).length;
          const reads = yield* Effect.result(server.client.instance.peers());
          return { sets, reads: reads._tag === "Success" };
        });
      // A rule in each network for one subject, whose token any server may show.
      const subject = "system:serviceaccount:games:racer";
      for (const network of [alpha, beta]) {
        yield* admin.admin.trust({ payload: { network, rule: { issuer: environment.issuer, audience: "minekube", subject, match: "exact", jwks: environment.jwks } } });
      }
      const ticket = yield* environment.token(subject);
      for (let trial = 0; trial < 24; trial++) {
        // An owner's removal racing the server joining again, and joining another network.
        const server = yield* instance(registry);
        yield* server.client.join.join({ payload: { network: alpha, token: ticket } });
        yield* Effect.all([
          Effect.result(Effect.andThen(Effect.sleep(`${trial % 12} millis`), admin.admin.remove({ query: { network: alpha, id: server.id } }))),
          Effect.result(server.client.join.join({ payload: { network: alpha, token: ticket } })),
          Effect.result(Effect.andThen(Effect.sleep(`${trial % 5} millis`), server.client.join.join({ payload: { network: beta, token: ticket } }))),
        ], { concurrency: 3 });
        const removed = yield* state(server);
        expect(removed.sets <= 1 && removed.reads === (removed.sets === 1)).toBe(true);

        // A move into beta racing the removal of the rule that would let it in.
        const mover = yield* instance(registry);
        const moverInvite = yield* admin.admin.invite({ payload: { network: alpha, lifetime: 3600 } });
        yield* mover.client.join.join({ payload: { network: alpha, token: moverInvite.token } });
        const moving = `system:serviceaccount:games:s${trial}`;
        yield* admin.admin.trust({ payload: { network: beta, rule: { issuer: environment.issuer, audience: "minekube", subject: moving, match: "exact", jwks: environment.jwks } } });
        const token = yield* environment.token(moving);
        yield* Effect.all([
          Effect.result(Effect.andThen(Effect.sleep(`${trial % 15} millis`), admin.admin.distrust({ query: { network: beta, issuer: environment.issuer, subject: moving } }))),
          Effect.result(mover.client.join.join({ payload: { network: beta, token } })),
        ], { concurrency: 2 });
        const moved = yield* state(mover);
        expect(moved.sets <= 1 && moved.reads === (moved.sets === 1)).toBe(true);
      }
    })), 180_000);

  test("an invite is used up once the join it was shown for ends, however it ends", () =>
    run(Effect.gen(function* () {
      const { registry, admin, alpha, beta } = yield* setup;
      for (let round = 0; round < 12; round++) {
        const server = yield* instance(registry);
        const [toAlpha, toBeta] = yield* Effect.all([
          admin.admin.invite({ payload: { network: alpha, lifetime: 3600 } }),
          admin.admin.invite({ payload: { network: beta, lifetime: 3600 } }),
        ], { concurrency: 2 });
        // Two joins at once: one may overtake the other after its network admitted the key.
        yield* Effect.all([
          Effect.result(server.client.join.join({ payload: { network: alpha, token: toAlpha.token } })),
          Effect.result(Effect.andThen(Effect.sleep(`${round % 4} millis`), server.client.join.join({ payload: { network: beta, token: toBeta.token } }))),
        ], { concurrency: 2 });
        yield* Effect.all([
          Effect.result(admin.admin.remove({ query: { network: alpha, id: server.id } })),
          Effect.result(admin.admin.remove({ query: { network: beta, id: server.id } })),
        ], { concurrency: 2 });
        for (const [network, invite] of [[alpha, toAlpha], [beta, toBeta]] as const) {
          const again = yield* Effect.result(server.client.join.join({ payload: { network, token: invite.token } }));
          expect(`${round} ${network}: ${again._tag}`).toBe(`${round} ${network}: Failure`);
        }
      }
    })), 180_000);

  test("a server that moves while its channel reconnects ends up where it joined, and a failed join of its own network keeps it there", () =>
    run(Effect.gen(function* () {
      const { registry, admin, invited, keysOf, alpha, beta } = yield* setup;
      const environment = yield* cluster;
      const subject = "system:serviceaccount:games:mover";
      for (const network of [alpha, beta]) {
        yield* admin.admin.trust({ payload: { network, rule: { issuer: environment.issuer, audience: "minekube", subject, match: "exact", jwks: environment.jwks } } });
      }
      const ticket = yield* environment.token(subject);
      const mover = yield* instance(registry);
      yield* mover.stay;
      for (let round = 0; round < 10; round++) {
        // Leaving the old network closes the channel, which connects again at once, while the new one admits it.
        const target = round % 2 === 0 ? alpha : beta;
        yield* mover.client.join.join({ payload: { network: target, token: ticket } });
        yield* eventually(mover.where, (where) => where === target, `round ${round}: not in ${target}`);
        expect((yield* keysOf(target)).includes(mover.id)).toBe(true);
      }

      // A member by invite shows a token whose rule goes at the same time: if that join is refused, it stays a member.
      for (let round = 0; round < 8; round++) {
        const server = yield* instance(registry);
        yield* invited(server, alpha);
        const racing = `system:serviceaccount:games:r${round}`;
        yield* admin.admin.trust({ payload: { network: alpha, rule: { issuer: environment.issuer, audience: "minekube", subject: racing, match: "exact", jwks: environment.jwks } } });
        const token = yield* environment.token(racing);
        const [, join] = yield* Effect.all([
          Effect.result(Effect.andThen(Effect.sleep(`${round % 4} millis`), admin.admin.distrust({ query: { network: alpha, issuer: environment.issuer, subject: racing } }))),
          Effect.result(server.client.join.join({ payload: { network: alpha, token } })),
        ], { concurrency: 2 });
        if (join._tag === "Failure") {
          expect((yield* keysOf(alpha)).includes(server.id)).toBe(true);
          const peers = yield* Effect.result(server.client.instance.peers());
          expect(peers._tag).toBe("Success");
        }
      }
    })), 180_000);

  test("another network's token lets in only the server that signed it, and only for a rule written as that network", () =>
    run(Effect.gen(function* () {
      const { registry, admin, until, invited, alpha, beta } = yield* setup;
      const arena = yield* instance(registry);
      yield* invited(arena, alpha);
      yield* arena.stay;
      yield* until(alpha, arena.id, true);
      const issuer = `${registry}/n/${alpha}`;

      // A network's rule takes its issuer as the registry writes it, and its keys from there, never given.
      const variants = [`${issuer}/`, `${registry}/N/${alpha}`, `${registry}/n/%61${String.slice(alpha, 1)}`, `${registry}/prefix/n/${alpha}`, `${registry}//n/${alpha}`];
      for (const variant of variants) {
        const refused = yield* Effect.flip(admin.admin.trust({ payload: { network: beta, rule: { kind: "network", issuer: variant, audience: "beta", subject: arena.id, match: "exact" } } }));
        expect(`${variant}: ${refused._tag}`).toBe(`${variant}: BadRequest`);
      }
      // Without the kind, a rule for a network's issuer, in any spelling, is refused and names --network-issuer: it
      // would let any member of that network in under another's subject.
      for (const variant of [issuer, ...variants]) {
        const plain = yield* Effect.flip(admin.admin.trust({ payload: { network: beta, rule: { issuer: variant, audience: "minekube", subject: arena.id, match: "exact" } } }));
        expect(`${variant}: ${plain.pipe(refusal)}`).toContain("--network-issuer");
      }
      const withKeys = yield* Effect.flip(admin.admin.trust({ payload: { network: beta, rule: { kind: "network", issuer, audience: "beta", subject: arena.id, match: "exact", jwks: { keys: [] } } } }));
      expect(withKeys.pipe(refusal)).toContain("from its registry");
      yield* admin.admin.trust({ payload: { network: beta, rule: { kind: "network", issuer, audience: "beta", subject: arena.id, match: "exact", labels: { from: "alpha" } } } });

      // A token arena signed is no ticket for another key: neither as arena's token, nor naming the other key.
      const stranger = yield* instance(registry);
      const arenaToken = yield* arena.token(issuer, "beta");
      const asStranger = yield* Effect.flip(stranger.client.join.join({ payload: { network: beta, token: arenaToken } }));
      expect(asStranger._tag).toBe("Forbidden");
      expect(asStranger.pipe(refusal)).toContain("only the server that signed it");
      const naming = yield* arena.token(issuer, "beta", stranger.id);
      const named = yield* Effect.flip(stranger.client.join.join({ payload: { network: beta, token: naming } }));
      expect(named.pipe(refusal)).toContain("the token's subject is not the key that signed it");

      // Arena itself moves to beta with its own token: alpha lets it go.
      yield* arena.client.join.join({ payload: { network: beta, token: arenaToken } });
      yield* until(beta, arena.id, true);
      yield* until(alpha, arena.id, false);
      yield* eventually(arena.where, (where) => where === beta, "the channel is not in beta");
    })), 180_000);
});
