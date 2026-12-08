/**
 * A network's managed instances, against a local API of its own (workerd, on a port of its own): creating them within
 * the grant of a host, changing them with compare-and-set, waiting for a change, deleting them, waking one for a
 * player, and the host's socket that hears of each; a host enrolling an instance with a token its key joins by, a
 * real connector among them. Callers are `mk` as the admin, the local host operator, and instances signed by their
 * key, as a bundle asks through its connector.
 */
import { BunServices } from "@effect/platform-bun";
import { type Grant, type Spec, ToHost } from "@minekube/network/Instances";
import { loginAudience } from "@minekube/network/Access";
import { HostKeys } from "@minekube/host";
import * as Hosts from "@minekube/network/Hosts";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { FromConnector, FromRegistry, proof, proofHeaders, Route } from "@minekube/network/Registry";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { Array, Clock, ConfigProvider, Duration, Effect, Fiber, FileSystem, Layer, Option, Order, Path, Random, Redacted, Ref, Schedule, Schema, Scope, Stream, String } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { apiBundle } from "./api-bundle.ts";
import { managerClient, throwawayApi } from "./minekube-api.ts";
import * as Operator from "@minekube/alchemy/Operator";
import { enrolledHost } from "./test-host.ts";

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
    /**
     * A token of its key for `audience` as a member of `network`, as its connector signs one: the network's issuer, its id
     * as subject and key id (`Identity.memberToken` checks it).
     */
    const token = (network: string, audience: string) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const part = (value: object) => Effect.map(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value), (text) => globalThis.Buffer.from(text).toString("base64url"));
        const header = yield* part({ alg: "EdDSA", kid: id, typ: "JWT" });
        const claims = yield* part({ iss: `${new URL(api).origin}/n/${network}`, sub: id, aud: audience, iat: Math.floor(at / 1000), exp: Math.floor(at / 1000) + 300 });
        const input = `${header}.${claims}`;
        const signature = yield* Effect.promise(() => crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(input)));
        return `${input}.${globalThis.Buffer.from(signature).toString("base64url")}`;
      }).pipe(Effect.orDie);
    /** A signed `GET` of `path`: its status, its `Retry-After`, and its body. */
    const get = (path: string) =>
      Effect.flatMap(signed, (headers) =>
        Effect.flatMap(HttpClient.HttpClient, (http) => http.execute(HttpClientRequest.setHeaders(HttpClientRequest.get(`${api}${path}`), headers)))).pipe(
          Effect.flatMap((response) => Effect.map(response.text, (body) => ({ status: response.status, retryAfter: response.headers["retry-after"], body }))),
          Effect.orDie,
        );
    /**
     * Its control channel, open until the scope closes, after a `Hello` as Paper 26.3 with `labels`, ready or not: `say`
     * sends it another message, as a `Hello` with other labels or a `Report` with another load; `heard` is what the
     * API said on it, in order, and `closed` the code it closed with, if it did.
     */
    const connect = (labels: Record<string, string> = {}, ready = true) =>
      Effect.flatMap(signed, (headers) =>
        Effect.acquireRelease(
          Effect.callback<{ readonly socket: WebSocket; readonly heard: Array<FromRegistry>; readonly closed: { code: number | undefined } }>((resume) => {
            // Bun's WebSocket takes headers; the DOM's type, which wins here, knows only protocols.
            const options: Bun.WebSocketOptions = { headers };
            const socket: WebSocket = Reflect.construct(WebSocket, [`${String.replace(/^http/u, "ws")(api)}/v1/connect`, options]);
            const heard: Array<FromRegistry> = [];
            const closed: { code: number | undefined } = { code: undefined };
            socket.addEventListener("message", (event) => {
              const decoded = decodeFromRegistry(globalThis.String(event.data));
              if (decoded._tag === "Some") heard.push(decoded.value);
            });
            socket.addEventListener("close", (event) => void (closed.code = event.code));
            socket.addEventListener("open", () => resume(Effect.succeed({ socket, heard, closed })));
          }),
          ({ socket }) => Effect.sync(() => socket.close()),
        )).pipe(
          Effect.map(({ socket, heard, closed }) => ({
            say: (message: FromConnector) => Effect.flatMap(Effect.orDie(encodeFromConnector(message)), (text) => Effect.sync(() => socket.send(text))),
            heard,
            closed,
          })),
          Effect.tap((channel) => channel.say(helloOf(labels, ready))),
        );
    const hello = connect();
    return { id, client, get, hello, connect, token };
  });

const encodeFromConnector = Schema.encodeEffect(Schema.fromJsonString(FromConnector));
const decodeFromRegistry = Schema.decodeUnknownOption(Schema.fromJsonString(FromRegistry));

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
  Digest.layerWebCrypto,
);

/** Why the API refused: the reason it gave, or what failed. */
const reasonOf = (error: { readonly _tag: string }) => ("reason" in error && typeof error.reason === "string" ? error.reason : error._tag);

/** A record's `resourceVersion`, which only a managed instance has. */
const versionOf = (record: { readonly _tag: string }) => ("resourceVersion" in record && typeof record.resourceVersion === "number" ? record.resourceVersion : 0);

/** The tag of a refusal's JSON body. */
const tagOf = (body: string) => Option.getOrUndefined(Option.map(Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ _tag: Schema.String })))(body), ({ _tag }) => _tag));

/**
 * A Minekube home whose cache holds the API bundle, built once for this file: each test's home links its cache here.
 * A home of its own would build it again for every test, an `alchemy dev` that takes minutes on a busy machine.
 */
const bundleHome = `${tmpdir()}/minekube-instances-test-${process.pid}`;

/** A local API of the test's own, with `settings` of its own, and what a test calls it with. */
const setupWith = (settings: Readonly<Record<string, string>>) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  yield* fs.symlink(path.join(bundleHome, "cache"), path.join(home, "cache"));
  const asMk = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })));
  const api = yield* asMk(throwawayApi(path.join(home, "api.log"), settings));
  const admin = yield* asMk(managerClient(api));
  const enrolled = yield* enrolledHost(api, admin, Operator.hostId);
  const relayJwt = yield* asMk(Operator.token("relay", api));
  const adminJwt = yield* asMk(Operator.token("admin", api));
  const hostToken = enrolled.token;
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
  /** The API as the local host calls it, with its token. */
  const host = yield* HttpApiClient.make(MinekubeApi, { baseUrl: api, transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(hostToken)) });
  // The local API keeps its state between runs, so each test's networks are its own.
  const run = (yield* Random.nextIntBetween(0, 2 ** 40)).toString(36);
  /**
   * The API as a login server calls it: a server of a network that has the role `login_server`, with a token its key
   * signs for the login audience on each request.
   */
  const loginNetwork = `login-${run}`;
  const loginServer = yield* instance(api);
  yield* admin.apiAccess.change({ payload: { adds: [{ role: "login_server", subject: `servers:${loginNetwork}` }] } });
  yield* invited(loginServer, loginNetwork);
  const login = yield* HttpApiClient.make(MinekubeApi, {
    baseUrl: api,
    transformClient: HttpClient.mapRequestEffect((request) => Effect.map(loginServer.token(loginNetwork, loginAudience), (token) => HttpClientRequest.bearerToken(request, token))),
  });
  /** The API as the account of a player, signed in as `mk login` does: a login server's code, then a session. */
  const account = (id: string, name: string) =>
    Effect.gen(function* () {
      const { code } = yield* login.login.login({ payload: { id, name } });
      const anyone = yield* HttpApiClient.make(MinekubeApi, { baseUrl: api });
      const session = yield* anyone.session.start({ payload: { code, device: "test" } });
      return yield* HttpApiClient.make(MinekubeApi, { baseUrl: api, transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(session.access)) });
    });
  return { api, home, admin, host, login, account, hostToken, relayToken, adminToken: Redacted.value(adminJwt), route, hostStatus, invited, alpha: `alpha-${run}`, beta: `beta-${run}` };
});
const setup = setupWith({});

/** The network's half of hosting (`uses`) and then the host's grant: instances run only where both are written. */
const granting = (admin: Effect.Success<ReturnType<typeof managerClient>>, request: { readonly params: { readonly network: string; readonly host: string }; readonly payload: Grant }) =>
  Effect.gen(function* () {
    yield* admin.hosts.put({ params: { host: request.params.host }, payload: {} });
    yield* admin.access.change({ params: { network: request.params.network }, payload: { adds: [{ role: "uses", subject: `host:${request.params.host}` }] } });
    return yield* admin.grant.grant(request);
  });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner | Signature.Signature | Digest.Digest>) =>
  Effect.runPromise(effect.pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    Effect.provide([services, BunServices.layer]),
  ));

beforeAll(() =>
  run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(bundleHome, { recursive: true });
    const asBundleHome = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: bundleHome })));
    yield* asBundleHome(apiBundle);
  })),
// Up to the 3 minutes `alchemy dev` gets to build it (api-bundle.ts), and the bundling around it.
240_000);

afterAll(() => run(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(bundleHome, { recursive: true, force: true }))));

describe("managed instances", () => {
  test("are created within a host's grant, changed by compare-and-set, waited for, listed and deleted, and the host hears of each", () =>
    run(Effect.gen(function* () {
      const { api, admin, hostToken, alpha } = yield* setup;
      const at = (ref: string) => ({ params: { network: alpha, ref } });

      // Without a host the network runs nothing.
      const unhosted = yield* Effect.flip(admin.instances.ensure({ ...at("main"), payload: { spec } }));
      expect(unhosted._tag === "NoHost" ? unhosted.network : unhosted._tag).toBe(alpha);
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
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
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: { ...grant, maxInstances: 2 } });
      const round: Spec = { ...spec, input: { map: "castle" } };
      yield* admin.instances.ensure({ ...at("round"), payload: { spec: round, initially: "Stopped" } });
      yield* admin.instances.ensure({ ...at("other"), payload: { spec, initially: "Stopped" } });
      // Stopped ones count too.
      const third = yield* Effect.flip(admin.instances.ensure({ ...at("third"), payload: { spec, initially: "Stopped" } }));
      expect(third._tag).toBe("OverQuota");

      // The list shows a spec without its input; the instance itself has it, and the same spec is the same instance.
      const listed = yield* admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { "minekube.com/instance": "round" } } } });
      expect(Array.map(listed.instances, (record) => (record._tag === "Managed" ? record.spec : undefined))).toEqual([spec]);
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
      const hosts = yield* admin.instances.hosts({ params: { network: alpha } });
      expect(Array.map(hosts, ({ host, grant: granted, uses, connected }) => [host, granted?.maxInstances, uses, connected])).toEqual([["host", 2, true, false]]);
    })), 120_000);

  test("long-polls hear every change of what they show: a phase by time alone, a joined server's load and labels", () =>
    run(Effect.gen(function* () {
      const { api, admin, invited, alpha } = yield* setup;
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });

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
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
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

  test("a revoke stops a host's instances gracefully: it hears them stopped, keeps its socket while it runs them, and gets them again on reconnect", () =>
    run(Effect.gen(function* () {
      const { api, admin, hostToken, alpha } = yield* setup;
      const at = (ref: string) => ({ params: { network: alpha, ref } });
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
      const host = yield* hostSocket(api, alpha, hostToken);
      yield* eventually(Effect.sync(() => host.heard), (heard) => heard.length > 0, "no Snapshot");
      const created = yield* admin.instances.ensure({ ...at("kept"), payload: { spec } });
      yield* eventually(Effect.sync(() => host.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.name === "kept" && message.instance.desired === "Running"), "not told to run");
      yield* admin.grant.revoke({ params: { network: alpha, host: "host" } });
      const stopped = yield* eventually(Effect.sync(() => host.heard), (heard) =>
        Array.some(heard, (message) => message._tag === "Changed" && message.instance.name === "kept" && message.instance.desired === "Stopped"), "not told to stop");
      expect(Option.getOrUndefined(Array.findLast(stopped, (message) => message._tag === "Changed"))).toMatchObject({ instance: { name: "kept", generation: created.generation, desired: "Stopped" } });
      expect(host.closed.code).toBeUndefined();
      // The instance stays, held back by the grant that went, with its volumes; the host hears it again on reconnect.
      const shown = yield* admin.instances.get({ ...at("kept"), query: {} });
      expect(shown._tag === "Managed" ? [shown.desired, Array.map(shown.conditions ?? [], ({ type }) => type)] : []).toEqual(["Running", ["NoGrant"]]);
      const again = yield* hostSocket(api, alpha, hostToken);
      const snapshot = yield* eventually(Effect.sync(() => again.heard), (heard) => heard.length > 0, "no Snapshot after the revoke");
      expect(snapshot[0]).toMatchObject({ _tag: "Snapshot", instances: [{ name: "kept", desired: "Stopped" }] });
      yield* admin.instances.delete({ ...at("kept"), query: {} });
    })), 120_000);

  test("a host learns the networks that grant it, with their grants, live by a long-poll, and only its own", () =>
    run(Effect.gen(function* () {
      const { api, admin, host, relayToken, adminToken, alpha, beta } = yield* setup;
      const http = yield* HttpClient.HttpClient;
      const statusWith = (token: string) =>
        Effect.map(http.execute(HttpClientRequest.get(`${api}/v1/hosts/self/networks`).pipe(HttpClientRequest.bearerToken(token))), (response) => response.status);
      // Only a host's token: not a relay's, not a forged one, and not an admin's, whose path names the host.
      const statuses = yield* Effect.forEach([relayToken, "not-a-token", adminToken], statusWith, { concurrency: 1 });
      expect(statuses).toEqual([401, 401, 401]);
      const empty = yield* host.host.networks({ query: {} });
      expect(empty.networks).toEqual([]);
      // The counter starts at the time, so it grows past what a host holds from an index that lost its records.
      const now = yield* Clock.currentTimeMillis;
      expect(empty.resourceVersion).toBeGreaterThan(now - 60_000);

      // A long-poll waiting on the set as it was hears the grant at once, with its limits.
      const waiting = yield* Effect.forkScoped(Effect.timed(host.host.networks({ query: { resourceVersion: empty.resourceVersion, wait: 25 } })));
      yield* Effect.sleep("300 millis");
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
      const [took, woken] = yield* Fiber.join(waiting);
      expect(woken.networks).toEqual([{ network: alpha, grant }]);
      expect(Duration.toMillis(took)).toBeLessThan(5_000);

      // A grant of another host is that host's alone; an admin reads either host's set as the host does.
      yield* granting(admin, { params: { network: beta, host: "other-host" }, payload: grant });
      const larger = { ...grant, maxRunning: 3 };
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: larger });
      const mine = yield* host.host.networks({ query: { resourceVersion: woken.resourceVersion, wait: 25 } });
      expect(mine.networks).toEqual([{ network: alpha, grant: larger }]);
      expect(mine.resourceVersion).toBeGreaterThan(woken.resourceVersion);
      const theirs = yield* admin.grant.granted({ params: { host: "other-host" } });
      expect(theirs.networks).toEqual([{ network: beta, grant }]);
      const asAdmin = yield* admin.grant.granted({ params: { host: "host" } });
      expect(asAdmin.networks).toEqual(mine.networks);
      // Nothing changes: the long-poll answers after its wait, with the same set.
      const quiet = yield* Effect.timed(host.host.networks({ query: { resourceVersion: mine.resourceVersion, wait: 1 } }));
      expect([quiet[1].resourceVersion, Duration.toMillis(quiet[0]) >= 900]).toEqual([mine.resourceVersion, true]);

      // A revoke wakes it too, and the network is gone from the set.
      const revoking = yield* Effect.forkScoped(host.host.networks({ query: { resourceVersion: mine.resourceVersion, wait: 25 } }));
      yield* Effect.sleep("300 millis");
      yield* admin.grant.revoke({ params: { network: alpha, host: "host" } });
      const revoked = yield* Fiber.join(revoking);
      const hostsLeft = yield* admin.instances.hosts({ params: { network: alpha } });
      // The grant is gone; the network still says it uses the host.
      expect([revoked.networks, hostsLeft]).toEqual([[], [{ host: "host", uses: true, connected: false }]]);
    })), 120_000);

  test("a host's capacity caps the sum of its grants, and a host asks for its networks at most so often", () =>
    run(Effect.gen(function* () {
      const { api, admin, host, hostToken, alpha, beta } = yield* setup;
      const capacity = { maxRunning: 3, maxMemoryMiB: 8192, maxVolumeMiB: 0 };
      const said = yield* host.host.networks({ query: capacity });
      expect(said.capacity).toEqual(capacity);
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
      const over = yield* Effect.flip(granting(admin, { params: { network: beta, host: "host" }, payload: grant }));
      expect([over._tag, over._tag === "Conflict" ? over.reason : ""]).toEqual(["Conflict", `host cannot take this grant of ${beta}: the host's grants would add up to 4 servers running, its capacity is 3`]);
      // A lower grant elsewhere makes room; a revoke always goes in.
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: { ...grant, maxRunning: 1 } });
      yield* granting(admin, { params: { network: beta, host: "host" }, payload: grant });
      yield* admin.grant.revoke({ params: { network: alpha, host: "host" } });
      const listed = yield* admin.grant.granted({ params: { host: "host" } });
      expect([listed.capacity, listed.networks]).toEqual([capacity, [{ network: beta, grant }]]);

      // Past 100 reads in 10 seconds, 429 with Retry-After.
      const http = yield* HttpClient.HttpClient;
      const read = http.execute(HttpClientRequest.get(`${api}/v1/hosts/self/networks`).pipe(HttpClientRequest.bearerToken(hostToken))).pipe(
        Effect.map((response) => ({ status: response.status, retryAfter: response.headers["retry-after"] })),
      );
      const answers = yield* Effect.forEach(Array.range(1, 110), () => read, { concurrency: 10 });
      const limited = Array.filter(answers, ({ status }) => status === 429);
      expect([limited.length > 0, limited[0]?.retryAfter]).toEqual([true, "10"]);
    })), 120_000);

  test("a login that finds no instance wakes a stopped entry, and the route says starting until it is Ready", () =>
    run(Effect.gen(function* () {
      const { api, admin, hostToken, route, alpha } = yield* setup;
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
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
      // And it says why, for the relay to tell the player.
      expect([full.unavailable, fullWake.unavailable]).toEqual(["OverQuota", "OverQuota"]);
      const asked = yield* route(`manual.${alpha}.localhost`, true);
      expect([asked.starting, asked.sleeping]).toEqual([undefined, undefined]);
      const unknown = yield* route(`nothing.${alpha}.localhost`, true);
      expect([unknown.instances, unknown.starting, unknown.sleeping, unknown.unavailable]).toEqual([[], undefined, undefined, undefined]);
    })), 120_000);

  test("a grant's sleepAfterSeconds stops a server no player was on for that long, whatever its game does, and never one with a player", () =>
    run(Effect.gen(function* () {
      const { api, admin, host, hostToken, route, alpha } = yield* setup;
      const at = (ref: string) => ({ params: { network: alpha, ref } });
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: { ...grant, sleepAfterSeconds: 2 } });
      const socket = yield* hostSocket(api, alpha, hostToken);
      yield* admin.instances.ensure({ ...at("lobby"), payload: { spec } });
      yield* eventually(Effect.sync(() => socket.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.enroll), "no Changed to enroll");
      const enrollment = yield* host.host.enroll({ ...at("lobby"), payload: { generation: 1 } });
      const key = yield* instance(api);
      yield* key.client.join.join({ payload: { network: alpha, token: enrollment.token } });
      const channel = yield* key.connect({}, true);
      const desired = Effect.map(admin.instances.get({ ...at("lobby"), query: {} }), (record) => (record._tag === "Managed" ? record.desired : undefined));
      // With a player on it, it runs past the time.
      yield* channel.say(reportOf(true, 1));
      yield* Effect.sleep("2500 millis");
      yield* channel.say(reportOf(true, 1));
      yield* Effect.sleep("300 millis");
      const kept = yield* desired;
      expect(kept).toBe("Running");
      // A server that starts again starts over: its first report once it takes players is no time past.
      yield* channel.say(reportOf(true, 0));
      yield* Effect.sleep("2200 millis");
      yield* channel.say(reportOf(false, 0));
      yield* channel.say(reportOf(true, 0));
      yield* Effect.sleep("300 millis");
      const restarted = yield* desired;
      expect(restarted).toBe("Running");
      // A login routed to it starts the time over too, before its player shows in a report.
      yield* Effect.sleep("1500 millis");
      yield* route(`lobby.${alpha}.localhost`, true);
      yield* Effect.sleep("1000 millis");
      yield* channel.say(reportOf(true, 0));
      yield* Effect.sleep("300 millis");
      const routed = yield* desired;
      expect(routed).toBe("Running");
      // Empty, the time starts with the first report that says so; a report past it stops the instance.
      yield* Effect.sleep("2200 millis");
      yield* channel.say(reportOf(true, 0));
      const slept = yield* eventually(desired, (state) => state === "Stopped", "it never slept");
      expect(slept).toBe("Stopped");
    })), 60_000);

  test("a host enrolls an instance with a token one key joins by, which hears its labels, then Self, then its bundles, and a get waiting on it answers once it is Ready", () =>
    run(Effect.gen(function* () {
      const { api, admin, host, hostToken, alpha, beta } = yield* setup;
      const at = (ref: string) => ({ params: { network: alpha, ref } });
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
      const socket = yield* hostSocket(api, alpha, hostToken);
      const round: Spec = { ...spec, input: { map: "castle" } };
      const created = yield* admin.instances.ensure({ ...at("round"), payload: { spec: round, labels: { game: "bedwars" } } });
      yield* eventually(Effect.sync(() => socket.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.enroll), "no Changed to enroll");

      // Only for the generation the instance is at, only by the host that runs it, only where a network grants it.
      const otherGeneration = yield* Effect.flip(host.host.enroll({ ...at("round"), payload: { generation: 2 } }));
      const nothing = yield* Effect.flip(host.host.enroll({ ...at("nothing"), payload: { generation: 1 } }));
      const ungranted = yield* Effect.flip(host.host.enroll({ params: { network: beta, ref: "round" }, payload: { generation: 1 } }));
      const notObserved = yield* Effect.flip(host.host.observe({ params: { network: beta }, payload: [] }));
      const asAdmin = yield* Effect.flip(admin.host.enroll({ ...at("round"), payload: { generation: 1 } }));
      expect([otherGeneration._tag, nothing._tag, ungranted._tag, notObserved._tag, asAdmin._tag]).toEqual(["Conflict", "Forbidden", "Forbidden", "NotGranted", "Unauthorized"]);
      // Orphans: the host deletes its instances there on this tagged answer alone, which names the network.
      const http = yield* HttpClient.HttpClient;
      const orphaned = yield* http.execute(HttpClientRequest.post(`${api}/v1/networks/${beta}/observations`).pipe(HttpClientRequest.bearerToken(hostToken), HttpClientRequest.bodyJsonUnsafe([])));
      const orphanedBody = yield* orphaned.json;
      expect([orphaned.status, orphanedBody]).toEqual([403, { _tag: "NotGranted", network: beta }]);

      const asked = yield* Clock.currentTimeMillis;
      const first = yield* host.host.enroll({ ...at("round"), payload: { generation: 1 } });
      // 32 random bytes in base32, good for 15 minutes.
      expect([/^mke_[a-z2-7]{52}$/u.test(first.token), first.expiresAt - asked >= 15 * 60_000 - 1_000, first.expiresAt - asked <= 15 * 60_000 + 5_000]).toEqual([true, true, true]);
      // A new token voids the last.
      const enrollment = yield* host.host.enroll({ ...at("round"), payload: { generation: 1 } });
      const late = yield* instance(api);
      const voided = yield* Effect.flip(late.client.join.join({ payload: { network: alpha, token: first.token } }));
      const why = reasonOf(voided);
      expect(why).toContain("the token is unknown, used, replaced or ran out");
      // Labels set after the token was made are the ones its key is admitted with.
      yield* admin.instances.set({ ...at("round"), payload: { labels: { game: "skywars" } } });

      // Two keys show the token at once: one is in.
      const [k1, k2] = yield* Effect.all([instance(api), instance(api)], { concurrency: 1 });
      const joined = yield* Effect.forEach([k1, k2], (key) => Effect.exit(key.client.join.join({ payload: { network: alpha, token: enrollment.token } })), { concurrency: "unbounded" });
      const winner = joined[0]?._tag === "Success" ? k1 : k2;
      const loser = winner === k1 ? k2 : k1;
      expect(Array.map(joined, (exit) => exit._tag).sort()).toEqual(["Failure", "Success"]);
      // A restart shows the spent token again: the key stays in; another key with it stays out. Restarts count against
      // no limit, however many: a cluster's instances share its address.
      const restarts = yield* Effect.forEach(Array.range(1, 120), () => Effect.exit(winner.client.join.join({ payload: { network: alpha, token: enrollment.token } })), { concurrency: 8 });
      expect(Array.filter(restarts, (exit) => exit._tag === "Failure")).toEqual([]);
      const spent = yield* Effect.flip(loser.client.join.join({ payload: { network: alpha, token: enrollment.token } }));
      expect(spent._tag).toBe("Forbidden");

      // On its channel: Welcome with the instance's labels, then Self, then the bundles.
      const channel = yield* winner.connect({}, false);
      const said = yield* eventually(Effect.sync(() => channel.heard), (heard) => heard.length >= 3, "nothing said on the channel");
      expect(Array.map(said, (message) => message._tag)).toEqual(["Welcome", "Self", "Bundles"]);
      expect(said[0]).toEqual({ _tag: "Welcome", network: alpha, labels: { game: "skywars" } });
      expect(said[1]).toEqual({ _tag: "Self", name: "round", generation: 1, input: { map: "castle" } });
      const bound = yield* eventually(admin.instances.get({ ...at("round"), query: {} }), (record) => record._tag === "Managed" && record.phase === "Joined", "never Joined");
      expect(bound._tag === "Managed" ? [bound.member?.id, bound.member?.labels["game"], bound.member?.labels["minekube.com/instance"]] : []).toEqual([winner.id, "skywars", "round"]);
      yield* eventually(Effect.sync(() => socket.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.name === "round" && !message.instance.enroll && message.instance.member === winner.id), "the host never hears the bound key");

      // A get waiting on it answers as soon as it says it is ready.
      const waiting = yield* Effect.forkChild(admin.instances.get({ ...at("round"), query: { after: versionOf(bound), wait: 25 } }));
      yield* Effect.sleep("300 millis");
      const readyAt = yield* Clock.currentTimeMillis;
      yield* channel.say(reportOf(true, 0));
      const ready = yield* Fiber.join(waiting);
      expect([ready._tag === "Managed" ? ready.phase : undefined, (yield* Clock.currentTimeMillis) - readyAt < 2_000]).toEqual(["Ready", true]);
      expect(versionOf(ready)).toBeGreaterThan(created.resourceVersion);

      // It joins by nothing but its token: an invite leaves it the instance's key, and unused, for another server.
      const invite = yield* admin.admin.invite({ payload: { network: alpha, lifetime: 3600 } });
      yield* winner.client.join.join({ payload: { network: alpha, token: invite.token } });
      const still = yield* admin.instances.get({ ...at("round"), query: {} });
      expect(still._tag === "Managed" ? [still.phase, still.member?.id] : []).toEqual(["Ready", winner.id]);
      const newcomer = yield* instance(api);
      yield* newcomer.client.join.join({ payload: { network: alpha, token: invite.token } });
      const joinedByInvite = yield* admin.instances.get({ ...at(newcomer.id), query: {} });
      expect(joinedByInvite._tag).toBe("Joined");
      // It belongs to its network: another network's invite is refused, and leaves it where it is, the invite unused.
      const toBeta = yield* admin.admin.invite({ payload: { network: beta, lifetime: 3600 } });
      const elsewhere = yield* Effect.flip(winner.client.join.join({ payload: { network: beta, token: toBeta.token } }));
      const elsewhereWhy = reasonOf(elsewhere);
      expect(elsewhereWhy).toContain(`managed instance's in ${alpha}`);
      const stays = yield* admin.instances.get({ ...at("round"), query: {} });
      expect(stays._tag === "Managed" ? stays.member?.id : undefined).toBe(winner.id);

      // A token for it while it has a key comes only as a re-key of that very key, which the refusal names.
      const plain = yield* Effect.flip(host.host.enroll({ ...at("round"), payload: { generation: 1 } }));
      const otherKey = yield* Effect.flip(host.host.enroll({ ...at("round"), payload: { generation: 1, rekey: newcomer.id } }));
      const plainWhy = reasonOf(plain);
      expect([plain._tag, otherKey._tag, String.includes(winner.id)(plainWhy)]).toEqual(["Conflict", "Conflict", true]);
      // The host re-keys it, as after it lost its key: that key is out at once, and a new one joins as it.
      const rekey = yield* host.host.enroll({ ...at("round"), payload: { generation: 1, rekey: winner.id } });
      yield* eventually(Effect.sync(() => channel.closed.code), (code) => code !== undefined, "the re-keyed key's channel stays open");
      const unkeyed = yield* admin.instances.get({ ...at("round"), query: {} });
      expect(unkeyed._tag === "Managed" ? [unkeyed.generation, unkeyed.member, unkeyed.phase === "Ready"] : []).toEqual([1, undefined, false]);
      const outOfDate = yield* Effect.flip(winner.client.join.join({ payload: { network: alpha, token: enrollment.token } }));
      expect(outOfDate._tag).toBe("Forbidden");
      const k3 = yield* instance(api);
      yield* k3.client.join.join({ payload: { network: alpha, token: rekey.token } });
      const rekeyed = yield* k3.connect({}, false);
      const told = yield* eventually(Effect.sync(() => rekeyed.heard), (heard) => heard.length >= 3, "nothing said to the new key");
      expect(Array.map(told, (message) => message._tag)).toEqual(["Welcome", "Self", "Bundles"]);
      yield* rekeyed.say(reportOf(true, 0));
      yield* eventually(admin.instances.get({ ...at("round"), query: {} }), (record) => record._tag === "Managed" && record.phase === "Ready" && record.member?.id === k3.id, "the new key never Ready");

      // With a player on, a new spec is refused unless forced; forced, the key is out and the host enrolls anew.
      yield* rekeyed.say(reportOf(true, 1));
      yield* eventually(admin.instances.get({ ...at("round"), query: {} }), (record) => record._tag === "Managed" && record.member?.load.players === 1, "no player on");
      const occupied = yield* Effect.flip(admin.instances.set({ ...at("round"), payload: { spec: { ...round, resources: { memoryMiB: 2048 } } } }));
      expect(occupied._tag).toBe("Occupied");
      const replaced = yield* admin.instances.set({ ...at("round"), payload: { spec: { ...round, resources: { memoryMiB: 2048 } }, force: true } });
      expect([replaced.generation, replaced.member, replaced.phase]).toEqual([2, undefined, "Pending"]);
      yield* eventually(Effect.sync(() => rekeyed.closed.code), (code) => code !== undefined, "the old key's channel stays open");
      const fenced = yield* Effect.flip(host.host.enroll({ ...at("round"), payload: { generation: 1 } }));
      expect(fenced._tag).toBe("Conflict");
      const again = yield* Effect.flip(k3.client.join.join({ payload: { network: alpha, token: rekey.token } }));
      expect(again._tag).toBe("Forbidden");

      // What the host sees: only the current generation counts, and a deleted instance seen gone is gone for good.
      yield* host.host.observe({ params: { network: alpha }, payload: [{ name: "round", generation: 1, state: "Failed", reason: "CrashLoop" }, { name: "round", generation: 2, state: "Running" }] });
      const starting = yield* admin.instances.get({ ...at("round"), query: {} });
      expect(starting._tag === "Managed" ? [starting.phase, starting.reason] : []).toEqual(["Starting", undefined]);
      yield* admin.instances.delete({ ...at("round"), query: {} });
      const terminating = yield* admin.instances.get({ ...at("round"), query: {} });
      expect(terminating._tag === "Managed" ? terminating.phase : undefined).toBe("Terminating");
      const deleting = yield* Effect.flip(admin.instances.ensure({ ...at("round"), payload: { spec: round } }));
      expect(deleting._tag).toBe("Conflict");
      // A list waiting on it hears it leave once the host saw it gone.
      const listed = yield* admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { game: "skywars" } } } });
      expect(listed.instances.length).toBe(1);
      const leaving = yield* Effect.forkChild(admin.instances.list({ params: { network: alpha }, query: { selector: { matchLabels: { game: "skywars" } }, after: listed.resourceVersion, wait: 25 } }));
      yield* Effect.sleep("300 millis");
      const seenGoneAt = yield* Clock.currentTimeMillis;
      yield* host.host.observe({ params: { network: alpha }, payload: [{ name: "round", generation: 2, state: "Gone" }] });
      const left = yield* Fiber.join(leaving);
      expect([left.instances, (yield* Clock.currentTimeMillis) - seenGoneAt < 5_000]).toEqual([[], true]);
      const gone = yield* Effect.flip(admin.instances.get({ ...at("round"), query: {} }));
      expect(gone._tag).toBe("NotFound");
      const tokenOfGone = yield* Effect.flip(host.host.enroll({ ...at("round"), payload: { generation: 2 } }));
      expect(tokenOfGone._tag).toBe("Forbidden");
      // The name starts over at a later generation, without the input it had.
      const next = yield* admin.instances.ensure({ ...at("round"), payload: { spec } });
      expect([next.generation, next.spec.input]).toEqual([3, undefined]);

      // A host that loses its grant loses the tokens it was given for its instances.
      const last = yield* host.host.enroll({ ...at("round"), payload: { generation: 3 } });
      yield* admin.grant.revoke({ params: { network: alpha, host: "host" } });
      const afterRevoke = yield* instance(api);
      const revoked = yield* Effect.flip(afterRevoke.client.join.join({ payload: { network: alpha, token: last.token } }));
      expect(revoked._tag).toBe("Forbidden");

      // Tokens that let nobody in are counted, at most so many from one address (or, where none is given, as here, by
      // one key), and refused with 429 past that.
      const guesser = yield* instance(api);
      const guesses = yield* Effect.forEach(Array.range(1, 120), (n) => Effect.flip(guesser.client.join.join({ payload: { network: alpha, token: `mke_guess${n}` } })), { concurrency: 8 });
      expect(Array.some(guesses, (error) => error._tag === "TooManyRequests")).toBe(true);
    })), 120_000);

  test("a real connector joins with the token file its host wrote, hears it is the instance, becomes Ready, stays in across a restart, and keeps a config change off while a player is on", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { api, home, admin, host, hostToken, alpha } = yield* setup;
      const at = { params: { network: alpha, ref: "main" } };
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
      const socket = yield* hostSocket(api, alpha, hostToken);
      const created = yield* admin.instances.ensure({ ...at, payload: { spec, labels: { game: "parkour" } } });

      // The host writes the token into a file the connector's join names, and starts it.
      const enrollment = yield* host.host.enroll({ ...at, payload: { generation: created.generation } });
      const data = path.join(home, "main");
      yield* fs.makeDirectory(data, { recursive: true });
      yield* fs.writeFileString(path.join(data, "enrollment"), enrollment.token, { mode: 0o600 });
      const config = path.join(data, "connector.json");
      const loadFile = path.join(data, "load");
      const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ relays: [], directory: { api }, join: { network: alpha, token: "enrollment" } });
      yield* fs.writeFileString(config, json);
      const root = path.resolve(import.meta.dirname, "../..");
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      /** The connector, until the scope closes: what it printed, line by line. */
      const connector = Effect.gen(function* () {
        const process = yield* spawner.spawn(ChildProcess.make("cargo", ["run", "--quiet", "-p", "connector", "--example", "managed", "--", config, loadFile], { cwd: root, stdin: "ignore", stderr: "inherit" }));
        const lines: Array<string> = [];
        yield* Effect.forkScoped(Stream.runForEach(Stream.splitLines(Stream.decodeText(process.stdout)), (line) => Effect.sync(() => void lines.push(line))));
        return lines;
      });
      /** Until the connector printed a line `check` takes, for up to three minutes (it may build first). */
      const printed = (lines: Array<string>, check: (line: string) => boolean, reason: string) =>
        Effect.sync(() => Array.findFirst(lines, check)).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.mapError(() => Waiting.make({ reason })),
          Effect.retry(Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "3 minutes" }))),
        );
      const self = `managed {"_tag":"Managed","name":"main","generation":${created.generation}}`;
      /** The instance, once a long-poll from `after` on shows it Ready, for at most `within`. */
      const readyFrom = (after: number) =>
        admin.instances.get({ ...at, query: { after, wait: 25 } }).pipe(
          Effect.filterOrFail((record) => record._tag === "Managed" && record.phase === "Ready", (record) => Waiting.make({ reason: `still ${record._tag === "Managed" ? record.phase : record._tag}` })),
          Effect.retry({ while: (error) => error._tag === "Waiting", times: 40 }),
        );

      // A get waits on it from before it started, and answers once it is Ready.
      const waiting = yield* Effect.forkChild(readyFrom(created.resourceVersion));
      const id = yield* Effect.scoped(Effect.gen(function* () {
        const lines = yield* connector;
        const started = yield* printed(lines, String.startsWith("instance "), "the connector never started");
        yield* printed(lines, (line) => line === self, "the connector never heard it is the instance");
        const ready = yield* Fiber.join(waiting);
        const key = String.slice(started, "instance ".length);
        expect(ready._tag === "Managed" ? [ready.member?.id, ready.member?.labels["game"], ready.member?.labels["minekube.com/instance"]] : []).toEqual([key, "parkour", "main"]);
        yield* eventually(Effect.sync(() => socket.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.name === "main" && !message.instance.enroll), "the host still hears it enrolls");
        return key;
      }));

      // Stopped and started again with its key: the spent token in its file lets it in quietly, as the same instance.
      const stopped = yield* admin.instances.get({ ...at, query: {} });
      const lines = yield* connector;
      yield* printed(lines, (line) => line === `instance ${id}`, "the connector came back with another key");
      yield* printed(lines, (line) => line === self, "the restarted connector never heard it is the instance");
      const back = yield* readyFrom(versionOf(stopped));
      expect(back._tag === "Managed" ? [back.generation, back.member?.id] : []).toEqual([created.generation, id]);

      // A player on it: a change of its spec waits for them, unless forced.
      yield* fs.writeFileString(loadFile, "true 1");
      yield* admin.instances.get({ ...at, query: {} }).pipe(
        Effect.filterOrFail((record) => record._tag === "Managed" && record.member?.load.players === 1, () => Waiting.make({ reason: "no player on" })),
        Effect.retry(Schedule.spaced("200 millis").pipe(Schedule.upTo({ duration: "30 seconds" }))),
      );
      const occupied = yield* Effect.flip(admin.instances.set({ ...at, payload: { spec: { ...spec, resources: { memoryMiB: 2048 } } } }));
      expect(occupied._tag).toBe("Occupied");
      const stopping = yield* Effect.flip(admin.instances.set({ ...at, payload: { desired: "Stopped" } }));
      expect(stopping._tag).toBe("Occupied");
    })), 300_000);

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

/**
 * The grant of a host, against the real objects in workerd: a Worker that stops between the index (`Hosts`) and the
 * network (`Network.setGrant`), or comes late, as the API's faults make it (`MINEKUBE_API_FAULTS`, `HostIndex.Fault`).
 */
describe("a host's grants, between its index and the networks", () => {
  const faulty = setupWith({ MINEKUBE_API_FAULTS: "true" });

  /** Changes what `network` grants the host, `grant` or nothing, with `fault`: the answer's status. */
  const changeWith = (api: string, adminToken: string, admin: Effect.Success<ReturnType<typeof managerClient>>) => (network: string, change: typeof grant | undefined, fault?: string) =>
    Effect.andThen(
      // The network's half, so a grant is applied: it uses the host.
      change === undefined ? Effect.void : admin.access.change({ params: { network }, payload: { adds: [{ role: "uses", subject: "host:host" }] } }),
      Effect.flatMap(HttpClient.HttpClient, (http) => {
      const url = `${api}/v1/networks/${network}/hosts/host`;
      const request = change === undefined ? HttpClientRequest.delete(url) : HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.put(url), change);
      return http.execute(request.pipe(HttpClientRequest.bearerToken(adminToken), HttpClientRequest.setHeaders(fault === undefined ? {} : { "minekube-fault": fault })));
      }),
    ).pipe(Effect.map((response) => response.status), Effect.orDie);

  test("a change the Worker stopped after the index took it is applied by the host's next read, and one stopped after the network applied it is shown", () =>
    run(Effect.gen(function* () {
      const { api, admin, host, adminToken, alpha } = yield* faulty;
      const change = changeWith(api, adminToken, admin);
      const hostsOf = (network: string) => Effect.map(admin.instances.hosts({ params: { network } }), Array.flatMap(({ host, grant }) => (grant === undefined ? [] : [{ host, grant }])));

      // Stopped after the index: the network grants nothing yet, the host's next read applies it.
      const stopped = yield* change(alpha, grant, "stop-after-intend");
      const before = yield* hostsOf(alpha);
      expect([stopped, before]).toEqual([500, []]);
      const read = yield* host.host.networks({ query: {} });
      const applied = yield* hostsOf(alpha);
      expect([read.networks, applied]).toEqual([[{ network: alpha, grant }], [{ host: "host", grant }]]);

      // Stopped after the network: it revoked, and the host's next read shows it gone.
      const revoked = yield* change(alpha, undefined, "stop-after-set");
      const gone = yield* hostsOf(alpha);
      const after = yield* host.host.networks({ query: {} });
      expect([revoked, gone, after.networks]).toEqual([500, [], []]);

      // A revoke stopped after the index: the network still grants until the read applies it.
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
      const half = yield* change(alpha, undefined, "stop-after-intend");
      const still = yield* hostsOf(alpha);
      expect([half, still]).toEqual([500, [{ host: "host", grant }]]);
      const settled = yield* admin.grant.granted({ params: { host: "host" } });
      const left = yield* hostsOf(alpha);
      expect([settled.networks, left]).toEqual([[], []]);
    })), 120_000);

  test("a revoke that reaches the network after a newer grant never undoes it, and is answered 409, not 204", () =>
    run(Effect.gen(function* () {
      const { api, admin, host, adminToken, alpha } = yield* faulty;
      const change = changeWith(api, adminToken, admin);
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: grant });
      // The revoke is asked first and comes to the network a second later; a larger grant is asked and applied meanwhile.
      const revoking = yield* Effect.forkScoped(change(alpha, undefined, "pause-after-intend"));
      yield* Effect.sleep("300 millis");
      const larger = { ...grant, maxRunning: 3 };
      const granted = yield* change(alpha, larger);
      const revoked = yield* Fiber.join(revoking);
      expect([granted, revoked]).toEqual([200, 409]);
      const hosts = yield* admin.instances.hosts({ params: { network: alpha } });
      const read = yield* host.host.networks({ query: {} });
      expect([Array.map(hosts, ({ grant }) => grant), read.networks]).toEqual([[larger], [{ network: alpha, grant: larger }]]);
    })), 120_000);

  test("grants and revokes of several networks, crossing, stopping and coming late, end with the networks and the index alike", () =>
    run(Effect.gen(function* () {
      const { api, admin, host, adminToken, alpha, beta } = yield* faulty;
      const change = changeWith(api, adminToken, admin);
      const networks = [alpha, beta, `${alpha}-3`];
      const faults = [undefined, "stop-after-intend", "stop-after-set", "pause-after-intend"];
      const flows = Array.map(Array.range(1, 36), (n) => {
        const network = networks[n % networks.length] ?? alpha;
        const fault = faults[Math.floor(n / 3) % faults.length];
        return change(network, n % 4 === 0 ? undefined : { ...grant, maxRunning: 1 + (n % 3) }, fault);
      });
      const statuses = yield* Effect.forEach(flows, (flow) => flow, { concurrency: "unbounded" });
      expect(Array.every(statuses, (status) => [200, 204, 404, 409, 500].includes(status))).toBe(true);
      // A read settles what stayed pending; then the index and every network say the same, and stay so.
      const read = yield* host.host.networks({ query: {} });
      const held = yield* Effect.forEach(networks, (network) =>
        Effect.map(admin.instances.hosts({ params: { network } }), (hosts) => Array.flatMap(hosts, ({ grant }) => (grant === undefined ? [] : [{ network, grant }]))), { concurrency: 1 });
      const byNetwork = Order.mapInput(Order.String, ({ network }: { readonly network: string }) => network);
      expect(Array.sort(read.networks, byNetwork)).toEqual(Array.sort(Array.flatten(held), byNetwork));
      const again = yield* host.host.networks({ query: {} });
      expect(again).toEqual(read);
    })), 120_000);
});

/** What a login server, as Minekube's hub, may show a player who joined it: where they can play. */
describe("a login server", () => {
  test("learns whether a player linked their account, and the networks they own, each deployed or not, and nothing of others", () =>
    run(Effect.gen(function* () {
      const { login, account, alpha, beta } = yield* setup;
      const player = "00000000-0000-4000-8000-00000000c0de";
      const before = yield* login.login.player({ params: { player } });
      expect(before).toEqual({ linked: false, networks: [], truncated: false });

      // `mk login` with a code of the login server links the account, before it owns anything.
      const alex = yield* account(player, "Alex");
      const linked = yield* login.login.player({ params: { player } });
      expect(linked).toEqual({ linked: true, networks: [], truncated: false });

      // Its networks, and whether a version runs there; another account's network is not among them.
      yield* alex.account.create({ payload: { network: alpha } });
      const steve = yield* account("00000000-0000-4000-8000-00000000beef", "Steve");
      yield* steve.account.create({ payload: { network: beta } });
      const created = yield* login.login.player({ params: { player } });
      expect(created).toEqual({ linked: true, networks: [{ name: alpha, deployed: false }], truncated: false });
      yield* alex.admin.publish({ payload: { network: alpha, selector: "", bundles: [{ name: "game", platform: "paper", source: "export default 1;" }] } });
      const deployed = yield* login.login.player({ params: { player } });
      expect(deployed).toEqual({ linked: true, networks: [{ name: alpha, deployed: true }], truncated: false });
    })), 120_000);

  test("is the only one who may ask: a host's, a relay's or an admin's token, an account's session and a member's signature are refused", () =>
    run(Effect.gen(function* () {
      const { api, admin, host, account, relayToken, adminToken, invited, alpha } = yield* setup;
      const player = "00000000-0000-4000-8000-00000000c0df";
      const alex = yield* account(player, "Alex");
      const member = yield* instance(api);
      yield* invited(member, alpha);
      const http = yield* HttpClient.HttpClient;
      const withToken = (token: string) =>
        Effect.map(http.execute(HttpClientRequest.bearerToken(HttpClientRequest.get(`${api}/v1/logins/${player}`), token)), (response) => response.status);
      const statuses = yield* Effect.forEach([relayToken, adminToken, "not-a-token"], withToken, { concurrency: 1 });
      expect(statuses).toEqual([401, 401, 401]);
      const refused = yield* Effect.forEach(
        [host.login.player({ params: { player } }), alex.login.player({ params: { player } }), member.client.login.player({ params: { player } })],
        (request) => Effect.map(Effect.flip(request), (error) => error._tag),
        { concurrency: 1 },
      );
      expect(refused).toEqual(["Unauthorized", "Unauthorized", "Unauthorized"]);
      // A server of a network that is no login server of the API is refused with a valid token for the login audience, and a
      // token for another audience is refused, whose server is one.
      const own = yield* member.token(alpha, loginAudience);
      const other = yield* member.token(alpha, "minekube");
      const bodies = yield* Effect.forEach([own, other], (token) => Effect.map(withToken(token), (status) => status), { concurrency: 1 });
      expect(bodies).toEqual([401, 401]);
      // Until the API's admin gives that network the role; and takes it back.
      yield* admin.apiAccess.change({ payload: { adds: [{ role: "login_server", subject: `servers:${alpha}` }] } });
      const allowed = yield* withToken(own);
      const wrongAudience = yield* withToken(other);
      expect([allowed, wrongAudience]).toEqual([200, 401]);
      yield* admin.apiAccess.change({ payload: { removes: [{ role: "login_server", subject: `servers:${alpha}` }] } });
      const taken = yield* withToken(own);
      expect(taken).toBe(401);
    })), 120_000);

  test("is a network's servers only, and the sessions its codes give are never an admin of the API", () =>
    run(Effect.gen(function* () {
      const { admin, account } = yield* setup;
      // Only a network's servers are given the role: a token of an OIDC rule could sign in as anyone.
      const oidc = yield* Effect.flip(admin.apiAccess.change({ payload: { adds: [{ role: "login_server", subject: "oidc:ci" }] } }));
      expect(oidc._tag).toBe("BadRequest");
      // Whoever deploys to a login server can sign in as any account, so no account is an admin of the API.
      const id = "00000000-0000-4000-8000-0000000ad313";
      const root = yield* account(id, "Root");
      const made = yield* Effect.flip(admin.apiAccess.change({ payload: { adds: [{ role: "admin", subject: `account:${id}` }] } }));
      expect(made._tag).toBe("BadRequest");
      expect((yield* Effect.flip(root.apiAccess.list()))._tag).toBe("Forbidden");
    })), 120_000);

  test("asks at most so often for one player, which never slows its asking for another", () =>
    run(Effect.gen(function* () {
      const { login } = yield* setup;
      const busy = "00000000-0000-4000-8000-0000000b05e5";
      const other = "00000000-0000-4000-8000-0000000071e7";
      const answers = yield* Effect.forEach(Array.range(1, 130), () => Effect.result(login.login.player({ params: { player: busy } })), { concurrency: 10 });
      const limited = Array.filter(answers, (answer) => answer._tag === "Failure" && answer.failure._tag === "TooManyRequests");
      expect(limited.length).toBeGreaterThan(0);
      const another = yield* login.login.player({ params: { player: other } });
      expect(another).toEqual({ linked: false, networks: [], truncated: false });
    })), 120_000);

  test("gets a player's first 50 networks by name, and hears there are more", () =>
    run(Effect.gen(function* () {
      const { login, account, alpha } = yield* setup;
      const player = "00000000-0000-4000-8000-0000000005a1";
      const owner = yield* account(player, "Many");
      const names = Array.map(Array.range(1, 51), (n) => `${alpha}-m${String.padStart(n.toString(), 2, "0")}`);
      yield* Effect.forEach(names, (network) => owner.account.create({ payload: { network } }), { concurrency: 4, discard: true });
      const answer = yield* login.login.player({ params: { player } });
      expect(answer.truncated).toBe(true);
      expect(Array.map(answer.networks, (network) => network.name)).toEqual(Array.take(names, 50));
    })), 120_000);
});

/** What an account hears for a network it does not own, at the endpoints of networks and of their instances. */
describe("an account", () => {
  test("hears whether a network it does not own does not exist, is another account's, or only admins manage it", () =>
    run(Effect.gen(function* () {
      const { api, admin, login, account, alpha, beta } = yield* setup;
      const alex = yield* account("00000000-0000-4000-8000-0000000a1e70", "Alex");
      const steve = yield* account("00000000-0000-4000-8000-0000000a1e71", "Steve");
      yield* steve.account.create({ payload: { network: beta } });
      // An admin's invite marks a network taken before any server of it joins.
      const reserved = `${alpha}-admins`;
      yield* admin.admin.invite({ payload: { network: reserved, lifetime: 3600 } });
      const missing = `${alpha}-missing`;
      const refusals = (network: string) =>
        Effect.all([Effect.flip(alex.admin.revisions({ query: { network } })), Effect.flip(alex.instances.list({ params: { network }, query: {} }))], { concurrency: 1 }).pipe(
          Effect.map(Array.map((error) => [error._tag, reasonOf(error)])),
        );
      const [notThere, others, admins] = yield* Effect.all([refusals(missing), refusals(beta), refusals(reserved)], { concurrency: 1 });
      expect(notThere).toEqual(Array.replicate(["NotFound", `No network ${missing}. Create it with mk network create ${missing}`], 2));
      expect(others).toEqual(Array.replicate(["Forbidden", `${beta} belongs to another account`], 2));
      expect(admins).toEqual(Array.replicate(["Forbidden", `${reserved} has no owner: only admins of this API manage it`], 2));
      // As JSON with its tag, as the instance endpoints answer every refusal: list and ensure declare it.
      const { code } = yield* login.login.login({ payload: { id: "00000000-0000-4000-8000-0000000a1e70", name: "Alex" } });
      const anyone = yield* HttpApiClient.make(MinekubeApi, { baseUrl: api });
      const session = yield* anyone.session.start({ payload: { code, device: "test" } });
      const http = yield* HttpClient.HttpClient;
      const listed = yield* http.execute(HttpClientRequest.get(`${api}/v1/networks/${missing}/instances`).pipe(HttpClientRequest.bearerToken(session.access)));
      const ensured = yield* http.execute(HttpClientRequest.put(`${api}/v1/networks/${missing}/instances/main`).pipe(
        HttpClientRequest.bearerToken(session.access),
        HttpClientRequest.bodyJsonUnsafe({ spec }),
      ));
      const bodies = yield* Effect.all([listed.json, ensured.json], { concurrency: 1 });
      const notFound = { _tag: "NotFound", reason: `No network ${missing}. Create it with mk network create ${missing}` };
      expect([listed.status, ensured.status, ...bodies]).toEqual([404, 404, notFound, notFound]);
      // A network that does not exist stays free: the refusal took nothing, and the account may create it.
      const created = yield* alex.account.create({ payload: { network: missing } });
      expect(created.network).toBe(missing);
    })), 120_000);
});

/** The host an API grants each account's first network on its own (`MINEKUBE_DEFAULT_HOST`), as Minekube's grants Cloud Games. */
describe("the default host", () => {
  const free = { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 2048, sleepAfterSeconds: 600 };
  const hosted = setupWith({ MINEKUBE_DEFAULT_HOST: `{"host":"host","grant":{"maxRunning":1,"maxMemoryMiB":1536,"maxVolumeMiB":2048,"sleepAfterSeconds":600},"perAccount":1}` });
  const player = (n: number) => `00000000-0000-4000-8000-${String.padStart(n.toString(16), 12, "0")}`;

  test("runs the server of a new game (mk init), and refuses a bigger one saying which limit it passes", () =>
    run(Effect.gen(function* () {
      const { account, alpha, beta } = yield* hosted;
      // What mk init wrote before: 5120 MiB of volume, refused for the volume as the server is created stopped.
      const before = yield* account(player(11), "Before");
      yield* before.account.create({ payload: { network: beta } });
      const old: Spec = { ...spec, resources: { memoryMiB: 2048 }, volumes: { "/data": { name: "main", sizeMiB: 5120 } } };
      const refused = yield* Effect.flip(before.instances.ensure({ params: { network: beta, ref: "main" }, payload: { spec: old, initially: "Stopped" } }));
      expect(refused._tag === "OverQuota" ? [refused.reason, refused.limit] : [refused._tag]).toEqual([
        "This network may keep 2048 MiB of volumes; this would be 5120 MiB",
        { of: "maxVolumeMiB", most: 2048, would: 5120 },
      ]);
      // What it writes now (a Minekube.Instance of 1024 MiB) runs within the free grant (infra/network.run.ts, freeGrant).
      const now = yield* account(player(12), "Now");
      yield* now.account.create({ payload: { network: alpha } });
      const fresh: Spec = { ...spec, resources: { memoryMiB: 1024 } };
      const ensured = yield* now.instances.ensure({ params: { network: alpha, ref: "main" }, payload: { spec: fresh, labels: { "minekube.com/entry": "true" } } });
      expect([ensured.host, ensured.desired]).toEqual(["host", "Running"]);
    })), 120_000);

  test("is granted an account's network with its first instance, once, at most for one network of it, and an admin's change of the grant stays", () =>
    run(Effect.gen(function* () {
      const { admin, host, account, alpha, beta } = yield* hosted;
      const alex = yield* account(player(1), "Alex");
      // A network with no instance costs the host nothing: it gets no grant yet.
      yield* alex.account.create({ payload: { network: alpha } });
      const none = yield* admin.instances.hosts({ params: { network: alpha } });
      expect(none).toEqual([]);
      // Its first instance goes in at once, within the free grant, which the host reads as free.
      const ensured = yield* alex.instances.ensure({ params: { network: alpha, ref: "main" }, payload: { spec, initially: "Stopped" } });
      expect(ensured.host).toBe("host");
      const granted = yield* admin.instances.hosts({ params: { network: alpha } });
      const read = yield* host.host.networks({ query: {} });
      expect([Array.map(granted, ({ host, grant }) => ({ host, grant })), read.networks]).toEqual([[{ host: "host", grant: free }], [{ network: alpha, grant: free, free: true }]]);
      const big = yield* Effect.flip(alex.instances.ensure({ params: { network: alpha, ref: "big" }, payload: { spec: { ...spec, resources: { memoryMiB: 2048 } } } }));
      expect(big._tag).toBe("OverQuota");

      // The account's second network gets no free grant: it runs nothing until an admin grants a host.
      yield* alex.account.create({ payload: { network: beta } });
      const refused = yield* Effect.flip(alex.instances.ensure({ params: { network: beta, ref: "main" }, payload: { spec } }));
      const second = yield* admin.instances.hosts({ params: { network: beta } });
      expect([second, refused._tag]).toEqual([[], "NoHost"]);

      // Once given, the API never gives it again: a raise by an admin stays, and so does a revoke.
      const raised = { ...free, maxRunning: 2 };
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: raised });
      yield* alex.instances.ensure({ params: { network: alpha, ref: "other" }, payload: { spec, initially: "Stopped" } });
      const kept = yield* admin.instances.hosts({ params: { network: alpha } });
      expect(Array.map(kept, ({ grant }) => grant)).toEqual([raised]);
      yield* admin.grant.revoke({ params: { network: alpha, host: "host" } });
      const after = yield* Effect.flip(alex.instances.ensure({ params: { network: alpha, ref: "third" }, payload: { spec } }));
      const left = yield* admin.instances.hosts({ params: { network: alpha } });
      expect([after._tag, Array.map(left, ({ grant }) => grant)]).toEqual(["NoHost", [undefined]]);

      // Another account has its own free network, past any capacity the host said: free grants share what it has.
      yield* host.host.networks({ query: { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 2048 } });
      const steve = yield* account(player(2), "Steve");
      const steves = `${alpha}-steve`;
      yield* steve.account.create({ payload: { network: steves } });
      yield* steve.instances.ensure({ params: { network: steves, ref: "main" }, payload: { spec, initially: "Stopped" } });
      const his = yield* admin.instances.hosts({ params: { network: steves } });
      expect(Array.map(his, ({ grant }) => grant)).toEqual([free]);
    })), 120_000);

  test("gives no free grant past the volumes the host keeps for free networks: a new network hears it is full, until one leaves", () =>
    run(Effect.gen(function* () {
      const { admin, host, account, alpha, beta } = yield* hosted;
      yield* host.host.networks({ query: { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 2048, freeVolumeMiB: 2048 } });
      const alex = yield* account(player(6), "Alex");
      const made = yield* alex.account.create({ payload: { network: alpha } });
      yield* alex.instances.ensure({ params: { network: alpha, ref: "main" }, payload: { spec, initially: "Stopped" } });
      const steve = yield* account(player(7), "Steve");
      const his = yield* steve.account.create({ payload: { network: beta } });
      const refused = yield* Effect.flip(steve.instances.ensure({ params: { network: beta, ref: "main" }, payload: { spec } }));
      expect([made.hosting?.state, his.hosting?.state, refused._tag, refused._tag === "NoHost" ? refused.full : undefined]).toEqual(["free", "full", "NoHost", true]);
      expect(made.hosting?.reason).toBe(`${alpha} gets free hosting with its first instance (mk deploy). Its servers stop once no player has been on them for 10 minutes, and a join starts them again.`);
      expect(his.hosting?.reason).toBe(refused.message);
      expect(refused.message).toContain("Free hosting is full right now");
      // Once Alex's network leaves the host, Steve's gets it with its next ensure.
      yield* admin.grant.revoke({ params: { network: alpha, host: "host" } });
      const ensured = yield* steve.instances.ensure({ params: { network: beta, ref: "main" }, payload: { spec, initially: "Stopped" } });
      expect(ensured.host).toBe("host");
      // Alex had the one free network: another of Alex's hears why it has no free host.
      const second = yield* alex.account.create({ payload: { network: `${alpha}-two` } });
      expect(second.hosting).toEqual({ state: "taken", reason: `${alpha}-two has no free host: free hosting covers one network per account, and another of yours has it. An admin grants it a host (mk hosts grant)` });
    })), 120_000);

  test("never grants a network whose grant to the host an admin changed before, even a revoke, and the account keeps its free network for another", () =>
    run(Effect.gen(function* () {
      const { admin, account, alpha, beta } = yield* hosted;
      const alex = yield* account(player(5), "Alex");
      yield* alex.account.create({ payload: { network: alpha } });
      yield* granting(admin, { params: { network: alpha, host: "host" }, payload: free });
      yield* admin.grant.revoke({ params: { network: alpha, host: "host" } });
      // The account's first instance: its claim of the free grant is new, yet the host's index held a change of alpha.
      const refused = yield* Effect.flip(alex.instances.ensure({ params: { network: alpha, ref: "main" }, payload: { spec } }));
      const hosts = yield* admin.instances.hosts({ params: { network: alpha } });
      expect([refused._tag, Array.map(hosts, ({ grant }) => grant)]).toEqual(["NoHost", [undefined]]);
      // Its free network is still the account's, for another of its networks.
      const other = yield* alex.account.create({ payload: { network: beta } });
      const ensured = yield* alex.instances.ensure({ params: { network: beta, ref: "main" }, payload: { spec, initially: "Stopped" } });
      expect([other.hosting?.state, ensured.host]).toEqual(["free", "host"]);
    })), 120_000);

  test("a network its host has no room for tells the player it is full, as the relay says it", () =>
    run(Effect.gen(function* () {
      const { api, hostToken, account, route, alpha } = yield* hosted;
      const alex = yield* account(player(3), "Alex");
      yield* alex.account.create({ payload: { network: alpha } });
      yield* alex.instances.ensure({ params: { network: alpha, ref: "first" }, payload: { spec, initially: "Stopped" } });
      const socket = yield* hostSocket(api, alpha, hostToken);
      yield* alex.instances.ensure({ params: { network: alpha, ref: "lobby" }, payload: { spec, labels: { "minekube.com/entry": "true" }, initially: "Stopped" } });
      // A login wakes it; the host has no room, as a host past its capacity says (`Unschedulable`).
      yield* route(`${alpha}.localhost`, true);
      yield* eventually(Effect.sync(() => socket.heard), (heard) => Array.some(heard, (message) => message._tag === "Changed" && message.instance.desired === "Running"), "the host was not told");
      // Its first generation.
      const generation = 1;
      const http = yield* HttpClient.HttpClient;
      yield* http.execute(HttpClientRequest.post(`${api}/v1/networks/${alpha}/observations`).pipe(
        HttpClientRequest.bearerToken(hostToken),
        HttpClientRequest.bodyJsonUnsafe([{ name: "lobby", generation, state: "Failed", reason: "Unschedulable" }]),
      ));
      const full = yield* eventually(route(`${alpha}.localhost`, true), (answer) => answer.unavailable !== undefined, "the route says nothing");
      expect(full.unavailable).toBe("Unschedulable");
    })), 120_000);

  test("with unowned, also grants a network no account owns, which an admin names, with its first instance, once: the local API's own host", () =>
    run(Effect.gen(function* () {
      const { admin, alpha, beta } = yield* setupWith({ MINEKUBE_DEFAULT_HOST: Operator.defaultHost });
      // No grant until the first instance, and an instance of a network nobody owns goes straight to the host.
      const none = yield* admin.instances.hosts({ params: { network: alpha } });
      expect(none).toEqual([]);
      const ensured = yield* admin.instances.ensure({ params: { network: alpha, ref: "main" }, payload: { spec, initially: "Stopped" } });
      expect([ensured.host, ensured.desired]).toEqual([Operator.hostId, "Stopped"]);
      const granted = yield* admin.instances.hosts({ params: { network: alpha } });
      expect(Array.map(granted, ({ host }) => host)).toEqual([Operator.hostId]);
      // An admin's revoke stays: the next instance of that network is refused, not granted again.
      yield* admin.grant.revoke({ params: { network: alpha, host: Operator.hostId } });
      const refused = yield* Effect.flip(admin.instances.ensure({ params: { network: alpha, ref: "other" }, payload: { spec, initially: "Stopped" } }));
      expect(refused._tag).toBe("NoHost");
      // Another network, which no account made either, is granted on its own.
      const second = yield* admin.instances.ensure({ params: { network: beta, ref: "main" }, payload: { spec, initially: "Stopped" } });
      expect(second.host).toBe(Operator.hostId);
    })), 120_000);

  test("is none without MINEKUBE_DEFAULT_HOST: a new network has no host", () =>
    run(Effect.gen(function* () {
      const { admin, account, alpha } = yield* setup;
      const alex = yield* account(player(4), "Alex");
      yield* alex.account.create({ payload: { network: alpha } });
      const hosts = yield* admin.instances.hosts({ params: { network: alpha } });
      const refused = yield* Effect.flip(alex.instances.ensure({ params: { network: alpha, ref: "main" }, payload: { spec } }));
      expect([hosts, refused._tag]).toEqual([[], "NoHost"]);
    })), 120_000);
});

/**
 * Hosts of accounts, against the local API: who owns one, how its own key enrolls, rotates and is revoked, and the two
 * halves of hosting (the host's grant, the network's `uses`) with the instances' effective state.
 */
describe("hosts of accounts", () => {
  const player = (n: number) => `00000000-0000-4000-8000-${String.padStart((0xa000 + n).toString(16), 12, "0")}`;
  const spec1: Spec = { ...spec, resources: { memoryMiB: 512 } };

  /** A host's key held in memory, enrolled with `code`, and the API as it calls it with tokens of that key. */
  const enrolling = (api: string, host: string, code: string) =>
    Effect.gen(function* () {
      const kept = yield* Ref.make(Option.none<Redacted.Redacted<Hosts.HostSecret>>());
      const store: HostKeys.KeyStore = { load: Ref.get(kept), save: (secret) => Ref.set(kept, Option.some(secret)) };
      const record = yield* HostKeys.enroll({ host, api, code, store });
      const credentials = yield* HostKeys.credentials({ host, api, store });
      const client = yield* HttpApiClient.make(MinekubeApi, {
        baseUrl: api,
        transformClient: HttpClient.mapRequestEffect((request) => Effect.map(Effect.orDie(credentials.token), (token) => HttpClientRequest.bearerToken(request, token))),
      });
      return { record, store, credentials, client };
    });

  test("an account owns its hosts: another cannot read, enroll or take one, an admin gives an ownerless one an owner only by naming it, and a deleted id stays its owner's", () =>
    run(Effect.gen(function* () {
      const { admin, account } = yield* setup;
      const alex = yield* account(player(1), "Alex");
      const sam = yield* account(player(2), "Sam");
      const id = `h-${(yield* Random.nextIntBetween(0, 2 ** 30)).toString(36)}`;
      const made = yield* alex.hosts.put({ params: { host: id }, payload: {} });
      expect([made.host, made.owner, made.key]).toEqual([id, `account:${player(1)}`, undefined]);
      // The same again changes nothing; another account's put is a conflict, never a takeover.
      const again = yield* alex.hosts.put({ params: { host: id }, payload: {} });
      expect(again.createdAt).toBe(made.createdAt);
      const taken = yield* Effect.flip(sam.hosts.put({ params: { host: id }, payload: {} }));
      expect(taken._tag).toBe("Conflict");
      for (const refused of [sam.hosts.get({ params: { host: id } }), sam.hosts.enrollment({ params: { host: id } }), sam.hosts.delete({ params: { host: id } })]) {
        const error = yield* Effect.flip(refused);
        expect(error._tag).toBe("Forbidden");
      }
      const missing = yield* Effect.flip(alex.hosts.get({ params: { host: `${id}-missing` } }));
      expect(missing._tag).toBe("NotFound");
      const listed = yield* alex.hosts.list();
      const others = yield* sam.hosts.list();
      expect([Array.map(listed, ({ host }) => host), others]).toEqual([[id], []]);
      // An account may not name another owner, or an id the API keeps; an admin makes a host nobody owns.
      const named = yield* Effect.flip(alex.hosts.put({ params: { host: `${id}-2` }, payload: { owner: `account:${player(2)}` } }));
      expect(named._tag).toBe("Forbidden");
      const ownerless = yield* admin.hosts.put({ params: { host: `${id}-ops` }, payload: {} });
      expect(ownerless.owner).toBeUndefined();
      const opsRefused = yield* Effect.flip(alex.hosts.get({ params: { host: `${id}-ops` } }));
      expect(opsRefused._tag).toBe("Forbidden");
      // An account's put of an ownerless host never takes it over: the API keeps it (403).
      const notAdopted = yield* Effect.flip(alex.hosts.put({ params: { host: `${id}-ops` }, payload: {} }));
      expect(notAdopted._tag).toBe("Forbidden");
      expect((yield* admin.hosts.get({ params: { host: `${id}-ops` } })).owner).toBeUndefined();
      // The admin's put again without an owner is the same; naming one gives it that owner.
      expect((yield* admin.hosts.put({ params: { host: `${id}-ops` }, payload: {} })).owner).toBeUndefined();
      const adopted = yield* admin.hosts.put({ params: { host: `${id}-ops` }, payload: { owner: `account:${player(2)}` } });
      expect(adopted.owner).toBe(`account:${player(2)}`);
      // An admin's put without an owner of another's host is a conflict too, as is naming another owner.
      expect((yield* Effect.flip(admin.hosts.put({ params: { host: id }, payload: {} })))._tag).toBe("Conflict");
      expect((yield* Effect.flip(admin.hosts.put({ params: { host: id }, payload: { owner: `account:${player(2)}` } })))._tag).toBe("Conflict");
      // Deleted, its id stays its owner's: networks that used it named that host, so nobody else gets it.
      yield* alex.hosts.delete({ params: { host: id } });
      expect((yield* Effect.flip(alex.hosts.get({ params: { host: id } })))._tag).toBe("NotFound");
      expect((yield* Effect.flip(sam.hosts.put({ params: { host: id }, payload: {} })))._tag).toBe("Conflict");
      const again2 = yield* alex.hosts.put({ params: { host: id }, payload: {} });
      expect(again2.owner).toBe(`account:${player(1)}`);
      // Deleted again, an admin's delete of its id frees it for anyone.
      yield* alex.hosts.delete({ params: { host: id } });
      yield* admin.hosts.delete({ params: { host: id } });
      const freed = yield* sam.hosts.put({ params: { host: id }, payload: {} });
      expect(freed.owner).toBe(`account:${player(2)}`);
    })), 120_000);

  test("a host from before accounts, which networks grant but nobody claimed, is the API's: an account's put of it is refused, and a network's use alone keeps no id", () =>
    run(Effect.gen(function* () {
      const { admin, account, alpha } = yield* setup;
      const alex = yield* account(player(4), "Alex");
      const id = `old-${(yield* Random.nextIntBetween(0, 2 ** 30)).toString(36)}`;
      yield* granting(admin, { params: { network: alpha, host: id }, payload: grant });
      const refused = yield* Effect.flip(alex.hosts.put({ params: { host: id }, payload: {} }));
      expect(refused._tag).toBe("Forbidden");
      // A network's `uses` alone holds no id: a customer names a host before its provider makes it.
      const used = `${id}-used`;
      yield* admin.access.change({ params: { network: alpha }, payload: { adds: [{ role: "uses", subject: `host:${used}` }] } });
      const made = yield* alex.hosts.put({ params: { host: used }, payload: {} });
      expect(made.owner).toBe(`account:${player(4)}`);
    })), 120_000);

  test("enrolls with a code once, signs for this API only, rotates its key with the old one, and revoking it stops every token and socket at once", () =>
    run(Effect.gen(function* () {
      const { api, account, alpha } = yield* setup;
      const alex = yield* account(player(3), "Alex");
      const id = `k-${(yield* Random.nextIntBetween(0, 2 ** 30)).toString(36)}`;
      yield* alex.hosts.put({ params: { host: id }, payload: {} });
      yield* alex.account.create({ payload: { network: alpha } });
      const { code } = yield* alex.hosts.enrollment({ params: { host: id } });
      expect(String.startsWith(Hosts.enrollmentPrefix)(code)).toBe(true);

      // A code enrolls once; a wrong one never, and the API names nothing of why.
      const mine = yield* enrolling(api, id, code);
      expect(mine.record.key?.publicKey).toEqual(mine.credentials.publicKey);
      const spent = yield* Effect.flip(enrolling(api, id, code));
      expect(spent.reason).toContain("401");
      const guess = yield* Effect.flip(enrolling(api, id, `${Hosts.enrollmentPrefix}wrong`));
      expect(guess.reason).toContain("401");
      const self = yield* mine.client.hostSelf.self();
      expect([self.host, self.owner]).toEqual([id, `account:${player(3)}`]);

      // Its token names this API's origin: one for another API, or of another key, is refused.
      const origin = new URL(api).origin;
      const secret = yield* Effect.flatMap(mine.store.load, Option.match({ onNone: () => Effect.die("no key"), onSome: Effect.succeed }));
      const http = yield* HttpClient.HttpClient;
      const statusOf = (token: string) =>
        http.execute(HttpClientRequest.get(`${api}/v1/hosts/self`).pipe(HttpClientRequest.bearerToken(token))).pipe(Effect.map((response) => response.status), Effect.orDie);
      const own = yield* Effect.map(Hosts.token({ host: id, origin, secret }), Redacted.value);
      const elsewhere = yield* Effect.map(Hosts.token({ host: id, origin: "https://other.example", secret }), Redacted.value);
      const stranger = yield* Hosts.generateKey;
      const forged = yield* Effect.map(Hosts.token({ host: id, origin, secret: stranger.secret }), Redacted.value);
      const longLived = yield* Effect.map(Hosts.token({ host: id, origin, secret, lifetime: Hosts.tokenLifetime + 60 }), Redacted.value);
      const statuses = yield* Effect.forEach([own, elsewhere, forged, longLived, "garbage"], statusOf, { concurrency: 1 });
      expect(statuses).toEqual([200, 401, 401, 401, 401]);

      // A socket of the host is open to a network that granted it; rotating the key replaces the old one at once.
      const rotated = yield* HostKeys.rotate({ host: id, api, current: mine.credentials, store: mine.store });
      expect(rotated).not.toEqual(mine.credentials.publicKey);
      const oldKey = yield* statusOf(own);
      expect(oldKey).toBe(401);
      const next = yield* HostKeys.credentials({ host: id, api, store: mine.store });
      const nextToken = yield* next.token;
      const newKey = yield* statusOf(Redacted.value(nextToken));
      expect(newKey).toBe(200);

      // The owner revokes the key: nothing of it works, and the host enrolls again with a new code.
      yield* alex.hosts.revokeKey({ params: { host: id } });
      const afterRevoke = yield* statusOf(Redacted.value(nextToken));
      expect(afterRevoke).toBe(401);
      const revoked = yield* alex.hosts.get({ params: { host: id } });
      expect(revoked.key).toBeUndefined();
      const again = yield* alex.hosts.enrollment({ params: { host: id } });
      const back = yield* enrolling(api, id, again.code);
      expect(back.record.key).toBeDefined();
    })), 120_000);

  test("hosts a network where both halves are written, holds the rest back as asked for, and an instance says why it waits", () =>
    run(Effect.gen(function* () {
      const { api, account, alpha, beta } = yield* setup;
      const alex = yield* account(player(4), "Alex");
      const id = `c-${(yield* Random.nextIntBetween(0, 2 ** 30)).toString(36)}`;
      yield* alex.hosts.put({ params: { host: id }, payload: {} });
      yield* alex.account.create({ payload: { network: alpha } });
      yield* alex.account.create({ payload: { network: beta } });
      const { code } = yield* alex.hosts.enrollment({ params: { host: id } });
      const mine = yield* enrolling(api, id, code);

      // The host's half alone runs nothing: the owner of the host sees it waits, the host sees nothing of the network, and it is no host of it.
      const offered = yield* alex.grant.grant({ params: { network: alpha, host: id }, payload: { maxRunning: 2, maxMemoryMiB: 4096, maxVolumeMiB: 0 } });
      expect(offered.applied).toBe(false);
      const waiting = yield* alex.grant.granted({ params: { host: id } });
      expect(Array.map(waiting.networks, ({ network, pending }) => [network, pending])).toEqual([[alpha, true]]);
      const unseen = yield* mine.client.host.networks({ query: {} });
      expect(unseen.networks).toEqual([]);
      const refused = yield* Effect.flip(alex.instances.ensure({ params: { network: alpha, ref: "a" }, payload: { spec: spec1 } }));
      expect(refused._tag).toBe("NoHost");

      // The network's half joins it: now the host sees the network, and instances run on it.
      yield* alex.access.change({ params: { network: alpha }, payload: { adds: [{ role: "uses", subject: `host:${id}` }] } });
      const seen = yield* eventually(mine.client.host.networks({ query: {} }), (answer) => answer.networks.length === 1, "the host did not see alpha");
      expect(Array.map(seen.networks, ({ network, pending }) => [network, pending])).toEqual([[alpha, undefined]]);
      const first = yield* alex.instances.ensure({ params: { network: alpha, ref: "first" }, payload: { spec: spec1, initially: "Stopped" } });
      expect(first.host).toBe(id);

      // Both run within the grant. The host's owner lowers it to one: the newer is held back (its desire stays Running).
      yield* alex.instances.set({ params: { network: alpha, ref: "first" }, payload: { desired: "Running" } });
      yield* alex.instances.ensure({ params: { network: alpha, ref: "second" }, payload: { spec: spec1 } });
      yield* alex.grant.grant({ params: { network: alpha, host: id }, payload: { maxRunning: 1, maxMemoryMiB: 4096, maxVolumeMiB: 0 } });
      const second = yield* eventually(
        alex.instances.get({ params: { network: alpha, ref: "second" }, query: {} }),
        (record) => record._tag === "Managed" && Array.some(record.conditions ?? [], ({ type }) => type === "OverQuota"),
        "second was not held back",
      );
      expect(second._tag === "Managed" ? second.desired : undefined).toBe("Running");
      const firstNow = yield* alex.instances.get({ params: { network: alpha, ref: "first" }, query: {} });
      expect(firstNow._tag === "Managed" ? firstNow.conditions : undefined).toBeUndefined();
      // A higher priority takes the room the other had.
      const promoted = yield* alex.instances.set({ params: { network: alpha, ref: "second" }, payload: { priority: 10 } });
      expect(promoted._tag === "Managed" ? promoted.priority : undefined).toBe(10);
      const demoted = yield* eventually(
        alex.instances.get({ params: { network: alpha, ref: "first" }, query: {} }),
        (record) => record._tag === "Managed" && Array.some(record.conditions ?? [], ({ type }) => type === "OverQuota"),
        "first was not held back",
      );
      expect(demoted._tag === "Managed" ? demoted.desired : undefined).toBe("Running");
      const runs = yield* alex.instances.get({ params: { network: alpha, ref: "second" }, query: {} });
      expect(runs._tag === "Managed" ? runs.conditions : undefined).toBeUndefined();

      // The network takes its half back: the grant stays the host's, and the instances wait with NoGrant, nothing deleted.
      yield* alex.access.change({ params: { network: alpha }, payload: { removes: [{ role: "uses", subject: `host:${id}` }] } });
      const left = yield* eventually(
        alex.instances.get({ params: { network: alpha, ref: "second" }, query: {} }),
        (record) => record._tag === "Managed" && Array.some(record.conditions ?? [], ({ type }) => type === "NoGrant"),
        "second did not say NoGrant",
      );
      expect(left._tag === "Managed" ? left.desired : undefined).toBe("Running");
      const still = yield* alex.grant.granted({ params: { host: id } });
      expect(Array.map(still.networks, ({ network }) => network)).toEqual([alpha]);

      // Deleting the host takes every grant of it, and the instances wait for another.
      yield* alex.hosts.delete({ params: { host: id } });
      const gone = yield* alex.instances.hosts({ params: { network: alpha } });
      expect(Array.filter(gone, (granted) => granted.host === id && granted.grant !== undefined)).toEqual([]);
    })), 120_000);
});
