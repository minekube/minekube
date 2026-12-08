/**
 * A network's routes, against a local API of its own (workerd, on a port of its own): `mk route` as a developer runs it,
 * the API's refusals (a hostname another route holds, a route changed meanwhile), and where a relay's lookup of a typed
 * host leads with and without routes, among the servers that joined and the managed instances that sleep.
 */
import { BunServices } from "@effect/platform-bun";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { FromConnector, FromRegistry, proof, proofHeaders, Route } from "@minekube/network/Registry";
import { apex, NetworkRoute } from "@minekube/network/Routes";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { Array, Clock, ConfigProvider, Effect, FileSystem, Layer, Path, Random, Redacted, Schedule, Schema, Scope, Stream, String } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { apiBundle } from "./api-bundle.ts";
import { managerClient, throwawayApi } from "./minekube-api.ts";
import * as Operator from "@minekube/alchemy/Operator";
import { enrolledHost } from "./test-host.ts";

const cli = `${import.meta.dir}/cli.ts`;

const hex = (bytes: Uint8Array) => Array.join(Array.map(Array.fromIterable(bytes), (byte) => String.padStart(byte.toString(16), 2, "0")), "");

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** Until `check` holds, for at most 10 seconds. */
const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, check: (value: A) => boolean, reason: string) =>
  effect.pipe(
    Effect.filterOrFail(check, () => Waiting.make({ reason })),
    Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
  );

const encodeFromConnector = Schema.encodeEffect(Schema.fromJsonString(FromConnector));
const decodeFromRegistry = Schema.decodeUnknownOption(Schema.fromJsonString(FromRegistry));

/** A server that joined the network by itself: its key, admitted by an invite, and its control channel, open until the scope closes, after a `Hello` with `labels`. */
const server = (api: string, network: string, admin: Effect.Success<ReturnType<typeof managerClient>>, labels: Record<string, string>) =>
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
    const invite = yield* admin.admin.invite({ payload: { network, lifetime: 3600 } });
    yield* client.join.join({ payload: { network, token: invite.token } });
    const headers = yield* signed;
    const socket = yield* Effect.acquireRelease(
      Effect.callback<WebSocket>((resume) => {
        // Bun's WebSocket takes headers; the DOM's type, which wins here, knows only protocols.
        const options: Bun.WebSocketOptions = { headers };
        const opened: WebSocket = Reflect.construct(WebSocket, [`${String.replace(/^http/u, "ws")(api)}/v1/connect`, options]);
        opened.addEventListener("message", (event) => void decodeFromRegistry(globalThis.String(event.data)));
        opened.addEventListener("open", () => resume(Effect.succeed(opened)));
      }),
      (opened) => Effect.sync(() => opened.close()),
    );
    const hello = yield* Effect.orDie(encodeFromConnector({ _tag: "Hello", labels, platform: "paper", version: "26.3", load: { ready: true, players: 0, maxPlayers: 20 }, addrs: [] }));
    yield* Effect.sync(() => socket.send(hello));
    return id;
  });

/** What the host says it serves: Paper 26.3. */
const capabilities = `{"_tag":"Capabilities","versions":{"paper":["26.3"],"minestom":[]},"classes":[],"memorySnapshot":false}`;

/** The host's socket to `network`, open until the scope closes; says what it serves once open. */
const hostSocket = (api: string, network: string, token: string) =>
  Effect.acquireRelease(
    Effect.callback<WebSocket>((resume) => {
      const options: Bun.WebSocketOptions = { headers: { authorization: `Bearer ${token}` } };
      const socket: WebSocket = Reflect.construct(WebSocket, [`${String.replace(/^http/u, "ws")(api)}/v1/networks/${network}/host`, options]);
      socket.addEventListener("open", () => {
        socket.send(capabilities);
        resume(Effect.succeed(socket));
      });
    }),
    (socket) => Effect.sync(() => socket.close()),
  );

const services = Layer.mergeAll(
  FetchHttpClient.layer,
  Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
  Digest.layerWebCrypto,
);

/** A Minekube home whose cache holds the API bundle, built once for this file: each test's home links its cache here. */
const bundleHome = `${tmpdir()}/minekube-routes-test-${process.pid}`;

/** A local API of the test's own, `mk` against it as a developer runs it, and the lookups a relay makes. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  yield* fs.symlink(path.join(bundleHome, "cache"), path.join(home, "cache"));
  const asMk = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })));
  const api = yield* asMk(throwawayApi(path.join(home, "api.log")));
  const admin = yield* asMk(managerClient(api));
  const relayJwt = yield* asMk(Operator.token("relay", api));
  const enrolled = yield* enrolledHost(api, admin, Operator.hostId);
  const relayToken = Redacted.value(relayJwt);
  const hostToken = enrolled.token;
  const anonymous = yield* HttpApiClient.make(MinekubeApi, { baseUrl: api });
  const http = yield* HttpClient.HttpClient;
  /** The route a relay gets for `host`, for a login that found no instance to go to with `wake`. */
  const route = (host: string, wake = false) =>
    http.execute(HttpClientRequest.get(`${api}/v1/route`).pipe(
      HttpClientRequest.setUrlParams({ host, ...(wake ? { wake: "true" } : {}) }),
      HttpClientRequest.bearerToken(relayToken),
    )).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.flatMap(HttpClientResponse.schemaBodyJson(Route)));
  /** `mk` in a folder of its own: what it printed, both streams, and its exit code. */
  const project = yield* fs.makeTempDirectoryScoped();
  const mk = (...args: ReadonlyArray<string>) =>
    Effect.scoped(Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [cli, ...args], {
        cwd: project,
        env: { MINEKUBE_HOME: home, MINEKUBE_API: api, MK_OUTPUT: "human" },
        extendEnv: true,
        stdin: "ignore",
      }));
      const output = yield* Stream.mkString(Stream.decodeText(handle.all));
      const code: number = yield* handle.exitCode;
      return { code, output };
    }));
  const run = (yield* Random.nextIntBetween(0, 2 ** 40)).toString(36);
  return { api, admin, anonymous, hostToken, route, mk, network: `routes-${run}` };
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
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point, as in instances.test.ts.
    yield* Effect.provide(apiBundle, ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: bundleHome })));
  })),
// Up to the 3 minutes `alchemy dev` gets to build it (api-bundle.ts), and the bundling around it.
240_000);

afterAll(() => run(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(bundleHome, { recursive: true, force: true }))));

/** The ids of the instances a route leads to. */
const idsOf = (answer: Route) => Array.map(answer.instances, (instance) => instance.id);

describe("routes", () => {
  test("lead the bare address and each hostname to the servers their selector picks, and without any the entry stays minekube.com/entry=true", () =>
    run(Effect.gen(function* () {
      const { api, admin, route, mk, network } = yield* setup;
      const lobby = yield* server(api, network, admin, { "minekube.com/entry": "true" });
      const arena = yield* server(api, network, admin, { game: "arena", mode: "solo" });
      const duels = yield* server(api, network, admin, { game: "duels" });
      const where = (host: string) => Effect.map(eventually(route(host), (answer) => answer.instances.length > 0, `no instance at ${host}`), idsOf);

      // Without a route: the entry for the bare address, and nothing for a hostname that is no instance's name.
      const atFirst = yield* where(`${network}.localhost`);
      expect(atFirst).toEqual([lobby]);
      const unrouted = yield* route(`arena.${network}.localhost`);
      expect(idsOf(unrouted)).toEqual([]);
      const none = yield* mk("route", "list", "--network", network);
      expect(none).toMatchObject({ code: 0, output: expect.stringContaining("no routes") });

      // A hostname under the network, in the selector's text form.
      const set = yield* mk("route", "set", "arena", "game=arena,mode in (solo,duo)", "--network", network);
      expect(set).toMatchObject({ code: 0, output: `arena.${network} leads to game=arena,mode in (duo,solo) now\n` });
      const atArena = yield* where(`arena.${network}.localhost`);
      expect(atArena).toEqual([arena]);
      // Another hostname does not change the bare address.
      const atBare = yield* where(`${network}.localhost`);
      expect(atBare).toEqual([lobby]);

      // The bare address is a route too.
      const bare = yield* mk("route", "set", apex, "game=duels", "--network", network, "--json");
      expect(bare.code).toBe(0);
      const printed = yield* Schema.decodeEffect(Schema.fromJsonString(NetworkRoute))(bare.output);
      expect(printed).toMatchObject({ hostname: apex, selector: { matchLabels: { game: "duels" } } });
      const bareRoute = yield* route(`${network}.localhost`);
      expect(idsOf(bareRoute)).toEqual([duels]);
      // A route for the bare address leaves the other hostnames alone.
      const arenaRoute = yield* route(`arena.${network}.localhost`);
      expect(idsOf(arenaRoute)).toEqual([arena]);

      const listed = yield* mk("route", "list", "--network", network, "--json");
      const routes = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Array(NetworkRoute)))(listed.output);
      expect(Array.map(routes, (listedRoute) => listedRoute.hostname)).toEqual([apex, "arena"]);
      const text = yield* mk("route", "list", "--network", network);
      expect(text.output).toContain("game=duels");

      // Removing the bare address's route gives the default entry back.
      const removedBare = yield* mk("route", "remove", apex, "--network", network);
      expect(removedBare.code).toBe(0);
      const entry = yield* route(`${network}.localhost`);
      expect(idsOf(entry)).toEqual([lobby]);
      const removedArena = yield* mk("route", "rm", "arena", "--network", network);
      expect(removedArena.code).toBe(0);
      const gonePath = yield* route(`arena.${network}.localhost`);
      expect(idsOf(gonePath)).toEqual([]);
      const gone = yield* mk("route", "remove", "arena", "--network", network);
      expect(gone.code).not.toBe(0);
      expect(gone.output).toContain("has no route");
    })), 180_000);

  test("claim a hostname, never take one over by accident, and move or release only the revision a caller read", () =>
    run(Effect.gen(function* () {
      const { admin, anonymous, mk, network } = yield* setup;
      const at = (hostname: string) => ({ params: { network, hostname } });
      const arena = { matchLabels: { game: "arena" } };
      const duels = { matchLabels: { game: "duels" } };

      const first = yield* admin.routes.put({ ...at("arena"), payload: { selector: arena } });
      expect([first.hostname, first.selector, first.revision > 0]).toEqual(["arena", arena, true]);
      // Held: the same selector or another is refused, with the reason a person can act on.
      const taken = yield* Effect.flip(admin.routes.put({ ...at("arena"), payload: { selector: duels } }));
      expect(taken._tag).toBe("Conflict");
      expect(taken._tag === "Conflict" ? taken.reason : "").toContain("replace");
      const same = yield* Effect.flip(admin.routes.put({ ...at("arena"), payload: { selector: arena } }));
      expect(same._tag).toBe("Conflict");
      const refused = yield* mk("route", "set", "arena", "game=duels", "--network", network);
      expect(refused.code).not.toBe(0);
      expect(refused.output).toContain("--replace");
      const held = yield* admin.routes.list({ params: { network } });
      expect(held[0]).toEqual(first);

      // Moved at the revision it read; a stale revision is refused, so a change someone else made stands.
      const moved = yield* admin.routes.put({ ...at("arena"), payload: { selector: duels, replace: first.revision } });
      expect([moved.selector, moved.revision > first.revision]).toEqual([duels, true]);
      const stale = yield* Effect.flip(admin.routes.put({ ...at("arena"), payload: { selector: arena, replace: first.revision } }));
      expect(stale._tag).toBe("Conflict");
      const afterStale = yield* admin.routes.list({ params: { network } });
      expect(afterStale[0]?.selector).toEqual(duels);
      // The same selector at the current revision changes nothing.
      const unchanged = yield* admin.routes.put({ ...at("arena"), payload: { selector: duels, replace: moved.revision } });
      expect(unchanged).toEqual(moved);
      // A route that is gone is not moved: creating it again is a claim.
      const gone = yield* Effect.flip(admin.routes.put({ ...at("nothing"), payload: { selector: arena, replace: 5 } }));
      expect(gone._tag).toBe("Conflict");

      // Taken over on purpose.
      const forced = yield* mk("route", "set", "arena", "game=arena", "--network", network, "--replace");
      expect(forced.code).toBe(0);
      const takenOver = yield* admin.routes.list({ params: { network } });
      expect(takenOver[0]?.selector).toEqual(arena);

      // Released only at the revision it was read at; 404 where there is none.
      const current = takenOver[0];
      const wrongRevision = yield* Effect.flip(admin.routes.remove({ ...at("arena"), query: { ifRevision: moved.revision } }));
      expect(wrongRevision._tag).toBe("Conflict");
      yield* admin.routes.remove({ ...at("arena"), query: { ifRevision: current?.revision } });
      const left = yield* admin.routes.list({ params: { network } });
      expect(left).toEqual([]);
      const missing = yield* Effect.flip(admin.routes.remove({ ...at("arena"), query: {} }));
      expect(missing._tag).toBe("NotFound");
      // A revision never repeats after a removal.
      const again = yield* admin.routes.put({ ...at("arena"), payload: { selector: arena } });
      expect(again.revision).toBeGreaterThan(current?.revision ?? 0);

      // The bare address is `@` in the path, a hostname is one DNS label.
      yield* admin.routes.put({ ...at(apex), payload: { selector: arena } });
      const both = yield* admin.routes.list({ params: { network } });
      expect(Array.map(both, ({ hostname }) => hostname)).toEqual([apex, "arena"]);
      const bad = yield* mk("route", "set", "Not.A.Label", "game=arena", "--network", network);
      expect(bad.code).not.toBe(0);
      expect(bad.output).toContain("is no hostname");
      const empty = yield* mk("route", "set", "arena", "", "--network", network, "--replace");
      expect(empty.code).not.toBe(0);

      // Only the network's owner or an admin writes routes.
      const unauthorized = yield* Effect.flip(anonymous.routes.list({ params: { network } }));
      expect(unauthorized._tag).toBe("Unauthorized");
    })), 180_000);

  test("lead to managed instances, asleep ones too, and a login wakes one as for any route", () =>
    run(Effect.gen(function* () {
      const { api, admin, hostToken, route, network } = yield* setup;
      // Both halves of hosting: the network uses the host, and the host offers the network room.
      yield* admin.access.change({ params: { network }, payload: { adds: [{ role: "uses", subject: "host:host" }] } });
      yield* admin.grant.grant({ params: { network, host: "host" }, payload: { maxRunning: 2, maxMemoryMiB: 4096, maxVolumeMiB: 0 } });
      yield* hostSocket(api, network, hostToken);
      const spec = { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } } as const;
      yield* admin.instances.ensure({ params: { network, ref: "round-1" }, payload: { spec, labels: { game: "arena" }, initially: "Stopped" } });
      // Not labeled as an entry, and no route yet: nothing to wake for the bare address.
      const none = yield* route(`${network}.localhost`, true);
      expect([none.instances, none.starting, none.sleeping]).toEqual([[], undefined, undefined]);

      yield* admin.routes.put({ params: { network, hostname: apex }, payload: { selector: { matchLabels: { game: "arena" } } } });
      const asleep = yield* route(`${network}.localhost`);
      expect([asleep.instances, asleep.starting, asleep.sleeping]).toEqual([[], undefined, true]);
      const woken = yield* route(`${network}.localhost`, true);
      expect([woken.instances, woken.starting]).toEqual([[], true]);
      const instance = yield* admin.instances.get({ params: { network, ref: "round-1" }, query: {} });
      expect(instance._tag === "Managed" ? instance.desired : undefined).toBe("Running");

      // A hostname's route wins over the managed instance of that name; without one the instance's own hostname leads to it.
      yield* admin.instances.ensure({ params: { network, ref: "arena" }, payload: { spec, initially: "Stopped" } });
      yield* admin.routes.put({ params: { network, hostname: "arena" }, payload: { selector: { matchLabels: { game: "nothing" } } } });
      const routed = yield* route(`arena.${network}.localhost`, true);
      expect([routed.instances, routed.starting, routed.sleeping]).toEqual([[], undefined, undefined]);
      yield* admin.routes.remove({ params: { network, hostname: "arena" }, query: {} });
      const own = yield* route(`arena.${network}.localhost`, true);
      expect(own.starting).toBe(true);
    })), 180_000);
});
