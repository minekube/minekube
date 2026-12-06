/**
 * A network's managed instances, against a local API of its own (workerd, on a port of its own): creating them within
 * the grant of a host, changing them with compare-and-set, waiting for a change, deleting them, waking one for a
 * player, and the host's socket that hears of each. Callers are `mk` as the admin, the local host operator, and
 * instances signed by their key, as a bundle asks through its connector.
 */
import { BunServices } from "@effect/platform-bun";
import { type Spec, ToHost } from "@minekube/network/Instances";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { FromConnector, proof, proofHeaders, Route } from "@minekube/network/Registry";
import { describe, expect, test } from "bun:test";
import * as net from "node:net";
import { Array, Clock, ConfigProvider, Effect, Fiber, FileSystem, Layer, Option, Order, Path, Random, Redacted, Schedule, Schema, Scope, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcessSpawner } from "effect/process";
import { localApi, managerClient } from "./minekube-api.ts";
import * as Operator from "./operator.ts";

/** A port nothing listens on now, for the test's own api. */
const freePort = Effect.sync(() => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  const { port } = listener;
  listener.stop(true);
  return port;
});

const hex = (bytes: Uint8Array) => Array.join(Array.map(Array.fromIterable(bytes), (byte) => String.padStart(byte.toString(16), 2, "0")), "");

const spec: Spec = { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } };
/** What the host says it serves: Paper 26.3. */
const capabilities = `{"_tag":"Capabilities","versions":{"paper":["26.3"],"minestom":[]},"classes":[],"memorySnapshot":false}`;
const grant = { maxRunning: 2, maxMemoryMiB: 4096, maxVolumeMiB: 0 };

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** Until `check` holds, for at most 10 seconds. */
const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (value: A) => boolean, reason: string) =>
  effect.pipe(
    Effect.filterOrFail(check, () => Waiting.make({ reason })),
    Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
  );

/** An instance key that signs its requests, as a connector does for its bundles. */
const instance = (api: string) =>
  Effect.gen(function* () {
    const pair = yield* Effect.promise(() => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    const raw = yield* Effect.promise(() => crypto.subtle.exportKey("raw", pair.publicKey));
    const id = hex(new Uint8Array(raw));
    const signed = Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const signature = yield* Effect.promise(() => crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(proof(id, at))));
      return { [proofHeaders.id]: id, [proofHeaders.at]: `${at}`, [proofHeaders.signature]: hex(new Uint8Array(signature)) };
    });
    const client = yield* HttpApiClient.make(MinekubeApi, {
      baseUrl: api,
      transformClient: HttpClient.mapRequestEffect((request) => Effect.map(signed, (headers) => HttpClientRequest.setHeaders(request, headers))),
    });
    /** A signed `GET` of `path`: its status, its `Retry-After`, and its body. */
    const get = (path: string) =>
      Effect.flatMap(signed, (headers) =>
        Effect.flatMap(HttpClient.HttpClient, (http) => http.execute(HttpClientRequest.setHeaders(HttpClientRequest.get(`${api}${path}`), headers)))).pipe(
          Effect.flatMap((response) => Effect.map(response.text, (body) => ({ status: response.status, retryAfter: response.headers["retry-after"], body }))),
          Effect.orDie,
        );
    /**
     * Its control channel, open until the scope closes, after a `Hello` as Paper 26.3 with `labels`: `say` sends it
     * another message, as a `Hello` with other labels or a `Report` with another load.
     */
    const connect = (labels: Record<string, string> = {}) =>
      Effect.flatMap(signed, (headers) =>
        Effect.acquireRelease(
          Effect.callback<WebSocket>((resume) => {
            // Bun's WebSocket takes headers; the DOM's type, which wins here, knows only protocols.
            const options: Bun.WebSocketOptions = { headers };
            const socket: WebSocket = Reflect.construct(WebSocket, [`${String.replace(/^http/u, "ws")(api)}/v1/connect`, options]);
            socket.addEventListener("open", () => resume(Effect.succeed(socket)));
          }),
          (socket) => Effect.sync(() => socket.close()),
        )).pipe(
          Effect.map((socket) => ({
            say: (message: FromConnector) => Effect.flatMap(Effect.orDie(encodeFromConnector(message)), (text) => Effect.sync(() => socket.send(text))),
          })),
          Effect.tap((channel) => channel.say(helloOf(labels, true))),
        );
    const hello = connect();
    return { id, client, get, hello, connect };
  });

const encodeFromConnector = Schema.encodeEffect(Schema.fromJsonString(FromConnector));

/** A `Hello` as Paper 26.3 with `labels`, ready to take players or not. */
const helloOf = (labels: Record<string, string>, ready: boolean): FromConnector =>
  ({ _tag: "Hello", labels, platform: "paper", version: "26.3", load: { ready, players: 0, maxPlayers: 20 }, addrs: [] });

/** A `Report` with this load. */
const reportOf = (ready: boolean, players: number): FromConnector => ({ _tag: "Report", load: { ready, players, maxPlayers: 20 }, addrs: [] });

/** What a host's socket heard, and the socket. */
interface HostSocket {
  readonly heard: Array<ToHost>;
  readonly closed: { code: number | undefined };
  readonly send: (text: string) => void;
}

const decodeToHost = Schema.decodeUnknownOption(Schema.fromJsonString(ToHost));

/** The host's socket to `network`, open until the scope closes; says what it serves once open. */
const hostSocket = (api: string, network: string, token: string, announce = true) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly socket: WebSocket; readonly host: HostSocket }>((resume) => {
      // Bun's WebSocket takes headers; the DOM's type, which wins here, knows only protocols.
      const options: Bun.WebSocketOptions = { headers: { authorization: `Bearer ${token}` } };
      const socket: WebSocket = Reflect.construct(WebSocket, [`${String.replace(/^http/u, "ws")(api)}/v1/networks/${network}/host`, options]);
      const host: HostSocket = { heard: [], closed: { code: undefined }, send: (text) => socket.send(text) };
      socket.addEventListener("open", () => {
        if (announce) socket.send(capabilities);
        resume(Effect.succeed({ socket, host }));
      });
      socket.addEventListener("message", (event) => {
        const decoded = decodeToHost(globalThis.String(event.data));
        if (decoded._tag === "Some") host.heard.push(decoded.value);
      });
      socket.addEventListener("close", (event) => {
        host.closed.code = event.code;
        resume(Effect.succeed({ socket, host }));
      });
    }),
    ({ socket }) => Effect.sync(() => socket.close()),
  ).pipe(Effect.map(({ host }) => host));

const services = Layer.mergeAll(
  FetchHttpClient.layer,
  Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
);

/** The tag of a refusal's JSON body. */
const tagOf = (body: string) => Option.getOrUndefined(Option.map(Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ _tag: Schema.String })))(body), ({ _tag }) => _tag));

/** An API of the test's own, its admin (mk), a host token, and networks of the test's own. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  const port = yield* freePort;
  const asMk = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })));
  const api = yield* asMk(localApi(path.join(home, "api.log"), port));
  const admin = yield* asMk(managerClient(api));
  const hostJwt = yield* asMk(Operator.token("host", api));
  const relayJwt = yield* asMk(Operator.token("relay", api));
  const hostToken = Redacted.value(hostJwt);
  const relayToken = Redacted.value(relayJwt);
  const http = yield* HttpClient.HttpClient;
  /** The route a relay gets for `host`, for a login that found no instance with `wake`. */
  const route = (host: string, wake = false) =>
    http.execute(HttpClientRequest.get(`${api}/v1/route`).pipe(
      HttpClientRequest.setUrlParams({ host, ...(wake ? { wake: "true" } : {}) }),
      HttpClientRequest.bearerToken(relayToken),
    )).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.flatMap(HttpClientResponse.schemaBodyJson(Route)));
  /** The status the API answers a request to open a host's socket to `network` with `token`, before any upgrade. */
  // Over plain TCP: fetch sends no upgrade request.
  const hostStatus = (network: string, token: string) =>
    Effect.callback<number>((resume) => {
      const url = new URL(api);
      const socket = net.connect(Number(url.port), url.hostname, () =>
        socket.write(
          `GET /v1/networks/${network}/host HTTP/1.1\r\nhost: ${url.host}\r\nupgrade: websocket\r\nconnection: Upgrade\r\n` +
            `sec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nauthorization: Bearer ${token}\r\n\r\n`,
        ));
      socket.once("data", (data) => {
        socket.destroy();
        resume(Effect.succeed(Number(String.split(data.toString(), " ")[1])));
      });
      return Effect.sync(() => socket.destroy());
    });
  const invited = (member: Effect.Success<ReturnType<typeof instance>>, network: string) =>
    Effect.flatMap(admin.admin.invite({ payload: { network, lifetime: 3600 } }), (invite) => member.client.join.join({ payload: { network, token: invite.token } }));
  // The local API keeps its state between runs, so each test's networks are its own.
  const run = (yield* Random.nextIntBetween(0, 2 ** 40)).toString(36);
  return { api, admin, hostToken, route, hostStatus, invited, alpha: `alpha-${run}`, beta: `beta-${run}` };
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner | Signature.Signature>) =>
  Effect.runPromise(effect.pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    Effect.provide([services, BunServices.layer]),
  ));

describe("managed instances", () => {
  test("are created within a host's grant, changed by compare-and-set, waited for, listed and deleted, and the host hears of each", () =>
    run(Effect.gen(function* () {
      const { api, admin, hostToken, alpha } = yield* setup;
      const at = (ref: string) => ({ params: { network: alpha, ref } });

      // Without a host the network runs nothing.
      const unhosted = yield* Effect.flip(admin.instances.ensure({ ...at("main"), payload: { spec } }));
      expect(unhosted._tag === "NoHost" ? unhosted.network : unhosted._tag).toBe(alpha);
      yield* admin.grant.grant({ params: { network: alpha, host: "host" }, payload: grant });
      const host = yield* hostSocket(api, alpha, hostToken);
      const snapshot = yield* eventually(Effect.sync(() => host.heard), (heard) => heard.length > 0, "no Snapshot");
      expect(snapshot[0]).toMatchObject({ _tag: "Snapshot", network: alpha, instances: [] });

      // Created, and created again as it is; another spec under the name conflicts.
      const created = yield* admin.instances.ensure({ ...at("main"), payload: { spec, labels: { game: "bedwars" } } });
      expect([created.name, created.generation, created.phase, created.desired, created.host]).toEqual(["main", 1, "Pending", "Running", "host"]);
      const again = yield* admin.instances.ensure({ ...at("main"), payload: { spec, labels: { game: "bedwars" } } });
      expect(again.resourceVersion).toBe(created.resourceVersion);
      const conflict = yield* Effect.flip(admin.instances.ensure({ ...at("main"), payload: { spec: { ...spec, version: "26.4" } } }));
      expect(conflict._tag).toBe("Conflict");
      // A platform version no host serves.
      const unsupported = yield* Effect.flip(admin.instances.ensure({ ...at("other"), payload: { spec: { ...spec, version: "1.8.9" } } }));
      expect(unsupported._tag).toBe("Unsupported");
      // Past the grant's memory: 403 as Forbidden is, told apart by its tag.
      const over = yield* Effect.flip(admin.instances.ensure({ ...at("big"), payload: { spec: { ...spec, resources: { memoryMiB: 8192 } } } }));
      expect(over._tag).toBe("OverQuota");
      const changed = yield* eventually(Effect.sync(() => host.heard), (heard) => heard.length > 1, "no Changed");
      expect(changed[1]).toMatchObject({ _tag: "Changed", resourceVersion: created.resourceVersion, instance: { name: "main", generation: 1, desired: "Running", enroll: true } });

      // A long-poll answers once the instance changes.
      const waiting = yield* Effect.forkScoped(admin.instances.get({ ...at("main"), query: { after: created.resourceVersion, wait: 20 } }));
      yield* Effect.sleep("300 millis");
      const stale = yield* Effect.flip(admin.instances.set({ ...at("main"), payload: { desired: "Stopped", ifRevision: created.revision - 1 } }));
      expect(stale._tag).toBe("Conflict");
      const stopped = yield* admin.instances.set({ ...at("main"), payload: { desired: "Stopped", ifRevision: created.revision } });
      expect([stopped.desired, stopped.resourceVersion > created.resourceVersion]).toEqual(["Stopped", true]);
      const woken = yield* Fiber.join(waiting);
      expect(woken._tag === "Managed" ? woken.resourceVersion : undefined).toBe(stopped.resourceVersion);
      // Without a change, it answers after `wait`.
      const started = yield* Clock.currentTimeMillis;
      yield* admin.instances.get({ ...at("main"), query: { after: stopped.resourceVersion, wait: 1 } });
      expect((yield* Clock.currentTimeMillis) - started).toBeGreaterThanOrEqual(900);
      yield* eventually(Effect.sync(() => host.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.desired === "Stopped"), "no Stopped");

      const listed = yield* admin.instances.list({ params: { network: alpha }, query: {} });
      expect(Array.map(listed.instances, (record) => (record._tag === "Managed" ? record.name : record.member.id))).toEqual(["main"]);
      const byLabel = yield* admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { game: "skywars" } } } });
      expect(byLabel).toEqual({ resourceVersion: listed.resourceVersion, instances: [] });

      // A long-poll of the list answers once an instance it picks changes, not for one it does not pick.
      const watching = yield* Effect.forkChild(admin.instances.list({ params: { network: alpha }, query: { after: listed.resourceVersion, wait: 25 } }));
      const elsewhere = yield* Effect.forkChild(admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { game: "skywars" } }, after: listed.resourceVersion, wait: 2 } }));
      const pollStarted = yield* Clock.currentTimeMillis;
      yield* admin.instances.set({ ...at("main"), payload: { labels: { game: "parkour" } } });
      const heardChange = yield* Fiber.join(watching);
      expect((yield* Clock.currentTimeMillis) - pollStarted).toBeLessThan(10_000);
      expect(heardChange.resourceVersion).toBeGreaterThan(listed.resourceVersion);
      expect(Array.map(heardChange.instances, (record) => (record._tag === "Managed" ? record.labels : {}))).toEqual([{ game: "parkour" }]);
      const quiet = yield* Fiber.join(elsewhere);
      expect([quiet.instances, (yield* Clock.currentTimeMillis) - pollStarted >= 1_900]).toEqual([[], true]);

      // Deleted, if still the generation the caller saw.
      const wrongGeneration = yield* Effect.flip(admin.instances.delete({ ...at("main"), query: { ifGeneration: 2 } }));
      expect(wrongGeneration._tag).toBe("Conflict");
      yield* admin.instances.delete({ ...at("main"), query: { ifGeneration: 1 } });
      yield* eventually(Effect.sync(() => host.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.desired === "Gone"), "no Gone");
      const missing = yield* Effect.flip(admin.instances.delete({ ...at("nothing"), query: {} }));
      expect(missing._tag).toBe("NotFound");
    })), 120_000);

  test("keep within the grant's count, store their input apart, and are picked by the system labels a joined server shows", () =>
    run(Effect.gen(function* () {
      const { api, admin, invited, alpha } = yield* setup;
      const at = (ref: string) => ({ params: { network: alpha, ref } });
      yield* admin.grant.grant({ params: { network: alpha, host: "host" }, payload: { ...grant, maxInstances: 2 } });
      const round: Spec = { ...spec, definition: "bedwars", input: { map: "castle" } };
      yield* admin.instances.ensure({ ...at("round"), payload: { spec: round, initially: "Stopped" } });
      yield* admin.instances.ensure({ ...at("other"), payload: { spec, initially: "Stopped" } });
      // Stopped ones count too.
      const third = yield* Effect.flip(admin.instances.ensure({ ...at("third"), payload: { spec, initially: "Stopped" } }));
      expect(third._tag).toBe("OverQuota");

      // The list shows a spec without its input; the instance itself has it, and the same spec is the same instance.
      const listed = yield* admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { "minekube.com/instance": "round" } } } });
      expect(Array.map(listed.instances, (record) => (record._tag === "Managed" ? record.spec : undefined))).toEqual([{ ...spec, definition: "bedwars" }]);
      const got = yield* admin.instances.get({ ...at("round"), query: {} });
      expect(got._tag === "Managed" ? got.spec.input : undefined).toEqual({ map: "castle" });
      expect((yield* admin.instances.ensure({ ...at("round"), payload: { spec: round } })).generation).toBe(1);
      const other = yield* Effect.flip(admin.instances.ensure({ ...at("round"), payload: { spec: { ...round, input: { map: "desert" } } } }));
      expect(other._tag).toBe("Conflict");
      // A new spec takes its input along, or none.
      yield* admin.instances.set({ ...at("round"), payload: { spec: { ...round, input: { map: "desert" } } } });
      const desert = yield* admin.instances.get({ ...at("round"), query: {} });
      expect(desert._tag === "Managed" ? [desert.generation, desert.spec.input] : []).toEqual([2, { map: "desert" }]);
      yield* admin.instances.set({ ...at("round"), payload: { spec } });
      const plain = yield* admin.instances.get({ ...at("round"), query: {} });
      expect(plain._tag === "Managed" ? [plain.generation, plain.spec.input] : []).toEqual([3, undefined]);

      // A server that joined by itself, as Paper 26.3: a selector of system labels picks it and the managed ones alike.
      const hub = yield* instance(api);
      yield* invited(hub, alpha);
      yield* hub.hello;
      const names = (selector: string) =>
        Effect.map(
          eventually(admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { [selector]: selector === "minekube.com/platform" ? "paper" : "26.3" } } } }), (list) => list.instances.length === 3, `${selector} picks too few`),
          (list) => Array.sort(Array.map(list.instances, (record) => (record._tag === "Managed" ? record.name : "joined")), Order.String),
        );
      const byPlatform = yield* names("minekube.com/platform");
      const byVersion = yield* names("minekube.com/version");
      expect([byPlatform, byVersion]).toEqual([["joined", "other", "round"], ["joined", "other", "round"]]);

      // A long-poll of the list answers once a server it picked leaves the network.
      const before = yield* admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { "minekube.com/platform": "paper" } } } });
      const leaving = yield* Effect.forkChild(admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { "minekube.com/platform": "paper" } }, after: before.resourceVersion, wait: 25 } }));
      const removedAt = yield* Clock.currentTimeMillis;
      yield* admin.instances.delete({ ...at(hub.id), query: {} });
      const afterRemoval = yield* Fiber.join(leaving);
      expect((yield* Clock.currentTimeMillis) - removedAt).toBeLessThan(10_000);
      expect(Array.sort(Array.map(afterRemoval.instances, (record) => (record._tag === "Managed" ? record.name : "joined")), Order.String)).toEqual(["other", "round"]);

      // Admins see the hosts the network grants.
      const hosts = yield* admin.grant.hosts({ params: { network: alpha } });
      expect(Array.map(hosts, ({ host, grant: granted, connected }) => [host, granted.maxInstances, connected])).toEqual([["host", 2, false]]);
    })), 120_000);

  test("long-polls hear every change of what they show: a phase by time alone, a joined server's load and labels", () =>
    run(Effect.gen(function* () {
      const { api, admin, invited, alpha } = yield* setup;
      yield* admin.grant.grant({ params: { network: alpha, host: "host" }, payload: grant });

      // Nothing joins for it: it fails NeverJoined after startWithin, and a get waiting on it hears so then.
      const created = yield* admin.instances.ensure({ params: { network: alpha, ref: "late" }, payload: { spec: { ...spec, startWithin: 10 } } });
      const asked = yield* Clock.currentTimeMillis;
      const failing = yield* admin.instances.get({ params: { network: alpha, ref: "late" }, query: { after: created.resourceVersion, wait: 25 } });
      const answered = (yield* Clock.currentTimeMillis) - asked;
      expect(failing._tag === "Managed" ? [failing.phase, failing.reason, failing.resourceVersion > created.resourceVersion] : []).toEqual(["Failed", "NeverJoined", true]);
      expect(answered).toBeLessThan(15_000);
      // Its status moved its resourceVersion, not its revision: a set by the revision it was created at still applies.
      expect(failing._tag === "Managed" ? failing.revision : 0).toBe(created.revision);
      const relabeled = yield* admin.instances.set({ params: { network: alpha, ref: "late" }, payload: { labels: { tier: "b" }, ifRevision: created.revision } });
      expect(relabeled.revision).toBeGreaterThan(failing._tag === "Managed" ? failing.resourceVersion : 0);

      // A server joins by itself, not ready yet: a list watching for a label it does not show yet hears it say it.
      const hub = yield* instance(api);
      yield* invited(hub, alpha);
      const lobby = { matchLabels: { stage: "lobby" } };
      const quiet = yield* admin.instances.list({ params: { network: alpha }, query: { selector: lobby } });
      expect(quiet.instances).toEqual([]);
      const lobbies = yield* Effect.forkChild(admin.instances.list({ params: { network: alpha }, query: { selector: lobby, after: quiet.resourceVersion, wait: 25 } }));
      yield* Effect.sleep("300 millis");
      const channel = yield* hub.connect();
      yield* channel.say(helloOf({ stage: "lobby" }, false));
      const heard = yield* Fiber.join(lobbies);
      expect(Array.map(heard.instances, (record) => (record._tag === "Joined" ? [record.member.id, record.member.load.ready] : []))).toEqual([[hub.id, false]]);

      // A get waiting on it hears it become ready, at once.
      const readying = yield* Effect.forkChild(admin.instances.get({ params: { network: alpha, ref: hub.id }, query: { after: heard.resourceVersion, wait: 25 } }));
      yield* Effect.sleep("300 millis");
      const readyAt = yield* Clock.currentTimeMillis;
      yield* channel.say(reportOf(true, 0));
      const ready = yield* Fiber.join(readying);
      expect(ready._tag === "Joined" ? ready.member.load.ready : false).toBe(true);
      expect((yield* Clock.currentTimeMillis) - readyAt).toBeLessThan(5_000);

      // And a list watching the lobbies hears it leave them when it says another label.
      const now = yield* admin.instances.list({ params: { network: alpha }, query: { selector: lobby } });
      const leaving = yield* Effect.forkChild(admin.instances.list({ params: { network: alpha }, query: { selector: lobby, after: now.resourceVersion, wait: 25 } }));
      yield* Effect.sleep("300 millis");
      const movedAt = yield* Clock.currentTimeMillis;
      yield* channel.say(helloOf({ stage: "game" }, true));
      const left = yield* Fiber.join(leaving);
      expect([left.instances, (yield* Clock.currentTimeMillis) - movedAt < 5_000]).toEqual([[], true]);
      // The failed instance shows as its relabel left it: nothing stamped it again.
      const late = yield* admin.instances.get({ params: { network: alpha, ref: "late" }, query: {} });
      expect(late._tag === "Managed" ? late.resourceVersion : undefined).toBe(relabeled.resourceVersion);
    })), 120_000);

  test("a host hears of nothing it was not granted, and its socket closes when the grant goes", () =>
    run(Effect.gen(function* () {
      const { api, admin, hostToken, hostStatus, alpha } = yield* setup;
      // Refused before any upgrade: 403 for a host the network does not grant, 401 without a host's token.
      const ungranted = yield* hostStatus(alpha, hostToken);
      const forgedStatus = yield* hostStatus(alpha, "not-a-token");
      expect([ungranted, forgedStatus]).toEqual([403, 401]);
      const refused = yield* hostSocket(api, alpha, hostToken);
      yield* eventually(Effect.sync(() => refused.closed.code), (code) => code !== undefined, "an ungranted host's socket stays open");
      expect(refused.heard).toEqual([]);
      const forged = yield* hostSocket(api, alpha, "not-a-token");
      yield* eventually(Effect.sync(() => forged.closed.code), (code) => code !== undefined, "a socket without a host token stays open");

      // A grant, what the host serves and a revoke each move the network's version, so a change that read the host
      // before them (an ensure, a set, a wake) computes again rather than commit by the old grant.
      const version = Effect.map(admin.instances.list({ params: { network: alpha }, query: {} }), (list) => list.resourceVersion);
      const before = yield* version;
      yield* admin.grant.grant({ params: { network: alpha, host: "host" }, payload: grant });
      const granted = yield* version;
      const host = yield* hostSocket(api, alpha, hostToken);
      yield* eventually(Effect.sync(() => host.heard), (heard) => heard.length > 0, "no Snapshot");
      const served = yield* version;
      yield* admin.grant.revoke({ params: { network: alpha, host: "host" } });
      const revokedAt = yield* version;
      expect([granted > before, served > granted, revokedAt > served]).toEqual([true, true, true]);
      yield* eventually(Effect.sync(() => host.closed.code), (code) => code === 4003, "the socket stays open after the revoke");
      const again = yield* Effect.flip(admin.grant.revoke({ params: { network: alpha, host: "host" } }));
      expect(again._tag).toBe("NotFound");
    })), 120_000);

  test("a login that finds no instance wakes a stopped entry, and the route says starting until it is Ready", () =>
    run(Effect.gen(function* () {
      const { api, admin, hostToken, route, alpha } = yield* setup;
      yield* admin.grant.grant({ params: { network: alpha, host: "host" }, payload: grant });
      const host = yield* hostSocket(api, alpha, hostToken);
      const entry = { "minekube.com/entry": "true" };
      yield* admin.instances.ensure({ params: { network: alpha, ref: "lobby" }, payload: { spec, labels: entry, initially: "Stopped" } });
      yield* admin.instances.ensure({ params: { network: alpha, ref: "manual" }, payload: { spec, labels: entry, initially: "Stopped", wake: "manual" } });
      // No entry: players reach it by its own hostname only.
      yield* admin.instances.ensure({ params: { network: alpha, ref: "arena" }, payload: { spec, initially: "Stopped" } });

      // A plain lookup wakes nothing, but says one would wake for a login.
      const plain = yield* route(`${alpha}.localhost`);
      expect([plain.network, plain.instances, plain.starting, plain.sleeping]).toEqual([alpha, [], undefined, true]);
      const asleep = yield* admin.instances.get({ params: { network: alpha, ref: "lobby" }, query: {} });
      expect(asleep._tag === "Managed" ? asleep.desired : undefined).toBe("Stopped");

      // A login's lookup wakes the one that wakes on a route, and the route says starting.
      const woken = yield* route(`${alpha}.localhost`, true);
      expect([woken.instances, woken.starting]).toEqual([[], true]);
      const lobby = yield* admin.instances.get({ params: { network: alpha, ref: "lobby" }, query: {} });
      const manual = yield* admin.instances.get({ params: { network: alpha, ref: "manual" }, query: {} });
      expect([lobby._tag === "Managed" ? lobby.desired : undefined, manual._tag === "Managed" ? manual.desired : undefined]).toEqual(["Running", "Stopped"]);
      yield* eventually(Effect.sync(() => host.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.name === "lobby" && message.instance.desired === "Running"), "the host was not told");
      // Lookups after it say starting too, waking nothing more.
      const later = yield* route(`${alpha}.localhost`);
      expect([later.starting, later.sleeping]).toEqual([true, undefined]);

      // An instance's own hostname leads to it alone, and wakes it unless it wakes only when asked to.
      const own = yield* route(`arena.${alpha}.localhost`, true);
      expect([own.network, own.starting]).toEqual([alpha, true]);
      const arena = yield* admin.instances.get({ params: { network: alpha, ref: "arena" }, query: {} });
      expect(arena._tag === "Managed" ? arena.desired : undefined).toBe("Running");
      // Two run, all the grant lets run: another would not wake, so its route says neither sleeping nor starting.
      yield* admin.instances.ensure({ params: { network: alpha, ref: "spare" }, payload: { spec, initially: "Stopped" } });
      const full = yield* route(`spare.${alpha}.localhost`);
      const fullWake = yield* route(`spare.${alpha}.localhost`, true);
      expect([full.sleeping, full.starting, fullWake.sleeping, fullWake.starting]).toEqual([undefined, undefined, undefined, undefined]);
      const asked = yield* route(`manual.${alpha}.localhost`, true);
      expect([asked.starting, asked.sleeping]).toEqual([undefined, undefined]);
      const unknown = yield* route(`nothing.${alpha}.localhost`, true);
      expect([unknown.instances, unknown.starting, unknown.sleeping]).toEqual([[], undefined, undefined]);
    })), 120_000);

  test("instances ask for their own network's instances only, and as often as their limit lets them", () =>
    run(Effect.gen(function* () {
      const { api, invited, alpha, beta } = yield* setup;
      const member = yield* instance(api);
      const stranger = yield* instance(api);
      yield* invited(member, alpha);
      yield* invited(stranger, beta);

      const own = yield* member.get(`/v1/networks/${alpha}/instances`);
      expect(own.status).toBe(200);
      expect(own.body).toContain(member.id);
      // A member of another network: 403 as JSON, with its tag.
      const foreign = yield* stranger.get(`/v1/networks/${alpha}/instances`);
      expect([foreign.status, tagOf(foreign.body)]).toEqual([403, "Forbidden"]);
      // A member takes no server that joined by itself out of its network, not even itself.
      const removal = yield* Effect.flip(member.client.instances.delete({ params: { network: alpha, ref: member.id }, query: {} }));
      expect(removal._tag).toBe("Forbidden");
      // Unsigned and without a token: 401.
      const http = yield* HttpClient.HttpClient;
      const anonymous = yield* http.get(`${api}/v1/networks/${alpha}/instances`);
      expect(anonymous.status).toBe(401);

      // Past 100 requests in 10 seconds, 429 with when to ask again; another member is not slowed.
      const statuses = yield* Effect.forEach(Array.range(1, 130), () => member.get(`/v1/networks/${alpha}/instances`), { concurrency: 10 });
      const limited = Array.filter(statuses, (answer) => answer.status === 429);
      expect(limited.length).toBeGreaterThan(0);
      expect(limited[0]?.retryAfter).toBe("10");
      expect(tagOf(limited[0]?.body ?? "")).toBe("TooManyRequests");
      expect((yield* stranger.get(`/v1/networks/${beta}/instances`)).status).toBe(200);

      // A key in no network counts too, from its signature on: past its limit, 429 before anyone looks it up.
      const outsider = yield* instance(api);
      const outside = yield* Effect.forEach(Array.range(1, 130), () => outsider.get(`/v1/networks/${alpha}/instances`), { concurrency: 10 });
      expect(Array.dedupe(Array.map(outside, (answer) => answer.status))).toEqual([403, 429]);
    })), 120_000);
});
