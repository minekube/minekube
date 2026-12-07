/**
 * `Host.run` against an API of the test's own (Bun.serve, the host protocol only) and a host that keeps what it holds
 * in memory: the first message on a socket, the queue per instance, retries, batched observations, orphans and the
 * networks served as their set changes.
 */
import { BunServices, BunSocket } from "@effect/platform-bun";
import { type Assigned, type Observed, ToHost } from "@minekube/network/Instances";
import { describe, expect, test } from "bun:test";
import { Array, Duration, Effect, Latch, Layer, Logger, Option, Order, Queue, Redacted, Schedule, Schema, Scope, Stream, String, SubscriptionRef } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Host from "../src/Host.ts";
import { type Held, HostError, type Wanted } from "../src/Host.ts";

/** What the fake API saw, and what it answers. */
interface Api {
  readonly url: string;
  /** The networks that grant the host; a socket to another is refused with 403. */
  readonly granted: Set<string>;
  /** The status `POST …/observations` answers per network; 204 otherwise. */
  readonly observeStatus: Map<string, number>;
  /** The reasons an observation may not have: a batch with one is refused with 400, as by an API older than the host. */
  readonly unknownReasons: Set<string>;
  /** The body of a refusal of `POST …/observations` per network; "refused" otherwise. */
  readonly observeBody: Map<string, string>;
  /** The first message on each socket, by network. */
  readonly first: Map<string, string>;
  /** Each `POST …/observations` body, by network, in order. */
  readonly posted: Array<{ readonly network: string; readonly observed: ReadonlyArray<Observed> }>;
  /** The enrollment requests, as their bodies. */
  readonly enrolled: Array<{ readonly network: string; readonly name: string; readonly body: unknown }>;
  /** The bearer tokens of the requests and sockets, in order. */
  readonly tokens: Array<string>;
  /** What each network's socket gets once the host said what it serves: its `Snapshot`, encoded. */
  readonly snapshots: Map<string, string>;
  /** The networks with a socket open now. */
  readonly open: Set<string>;
  readonly send: (network: string, message: ToHost) => Effect.Effect<void>;
  readonly sendText: (network: string, text: string) => void;
  readonly close: (network: string, code: number) => void;
}

interface SocketData {
  readonly network: string;
}

const encodeToHost = (message: ToHost) => Effect.orDie(Schema.encodeEffect(Schema.fromJsonString(ToHost))(message));

const fakeApi = Effect.acquireRelease(
  Effect.sync(() => {
    const sockets = new Map<string, Bun.ServerWebSocket<SocketData>>();
    const state = {
      granted: new Set<string>(),
      observeStatus: new Map<string, number>(),
      observeBody: new Map<string, string>(),
      unknownReasons: new Set<string>(),
      first: new Map<string, string>(),
      posted: [] as Array<{ readonly network: string; readonly observed: ReadonlyArray<Observed> }>,
      enrolled: [] as Array<{ readonly network: string; readonly name: string; readonly body: unknown }>,
      tokens: [] as Array<string>,
      snapshots: new Map<string, string>(),
      open: new Set<string>(),
    };
    const server = Bun.serve<SocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request, server) => {
        const url = new URL(request.url);
        const token = String.replace(/^Bearer /u, "")(request.headers.get("authorization") ?? "");
        state.tokens.push(token);
        const parts = String.split(url.pathname, "/");
        const network = parts[3] ?? "";
        if (String.endsWith("/host")(url.pathname)) {
          if (!state.granted.has(network)) return new Response("grants this host nothing", { status: 403 });
          return server.upgrade(request, { data: { network } }) ? undefined : new Response("no upgrade", { status: 400 });
        }
        if (String.endsWith("/observations")(url.pathname)) {
          return request.json().then((observed: ReadonlyArray<Observed>) => {
            const unreadable = Array.some(observed, ({ reason }) => reason !== undefined && state.unknownReasons.has(reason));
            const status = unreadable ? 400 : state.observeStatus.get(network) ?? 204;
            if (status === 204) state.posted.push({ network, observed });
            return new Response(status === 204 ? null : state.observeBody.get(network) ?? "refused", { status });
          });
        }
        if (String.endsWith("/enrollments")(url.pathname)) {
          return request.json().then((body: unknown) => {
            state.enrolled.push({ network, name: parts[5] ?? "", body });
            return Response.json({ token: "mke_test", expiresAt: 0 });
          });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open: (socket) => {
          sockets.set(socket.data.network, socket);
          state.open.add(socket.data.network);
        },
        message: (socket, message) => {
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);
          if (text === "ping") return void socket.send("pong");
          if (state.first.has(socket.data.network)) return;
          state.first.set(socket.data.network, text);
          socket.send(state.snapshots.get(socket.data.network) ?? `{"_tag":"Snapshot","network":"${socket.data.network}","resourceVersion":1,"instances":[]}`);
        },
        close: (socket) => {
          if (sockets.get(socket.data.network) === socket) {
            sockets.delete(socket.data.network);
            state.open.delete(socket.data.network);
            state.first.delete(socket.data.network);
          }
        },
      },
    });
    const api: Api = {
      url: `http://127.0.0.1:${server.port}`,
      ...state,
      send: (network, message) => Effect.map(encodeToHost(message), (text) => void sockets.get(network)?.send(text)),
      sendText: (network, text) => void sockets.get(network)?.send(text),
      close: (network, code) => sockets.get(network)?.close(code, "closed by the test"),
    };
    return { server, api };
  }),
  ({ server }) => Effect.promise(() => server.stop(true)),
).pipe(Effect.map(({ api }) => api));

const spec = { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } } as const;
/** The `Snapshot` `network`'s next socket gets. */
const snapshot = (api: Api, network: string, instances: ReadonlyArray<Assigned>) =>
  Effect.map(encodeToHost({ _tag: "Snapshot", network, resourceVersion: 1, instances }), (text) => void api.snapshots.set(network, text));

const assigned = (name: string, generation: number, desired: Assigned["desired"], enroll = false): Assigned => ({ name, generation, spec, desired, enroll });

/** A host that keeps what it holds in memory, and records every reconcile. */
const memoryHost = (held: Array<Held> = [], options: { readonly reconcileTimeout?: Duration.Input } = {}) =>
  Effect.gen(function* () {
    const seen = yield* Queue.unbounded<{ readonly network: string; readonly observed: Observed }>();
    const reconciled: Array<{ readonly network: string; readonly instance: Wanted }> = [];
    /** How many of the next reconciles of a name fail. */
    const failing = new Map<string, number>();
    /** A reconcile of a name waits until this is released. */
    const gates = new Map<string, Effect.Effect<void>>();
    const host = Host.make({
      capabilities: { versions: { paper: ["26.3"], minestom: [] }, classes: [], memorySnapshot: false },
      reconcile: (network, instance, enroll) =>
        Effect.gen(function* () {
          reconciled.push({ network, instance });
          const gate = gates.get(instance.name);
          if (gate !== undefined) yield* gate;
          const failures = failing.get(instance.name) ?? 0;
          if (failures > 0) {
            failing.set(instance.name, failures - 1);
            return yield* HostError.make({ reason: "not now" });
          }
          if (instance.desired === "Running" && instance.enroll) yield* enroll();
          const index = Array.findFirstIndex(held, (item) => item.network === network && item.name === instance.name);
          if (Option.isSome(index)) held.splice(index.value, 1);
          if (instance.desired !== "Gone") held.push({ network, name: instance.name, generation: instance.generation });
        }),
      inventory: Effect.sync(() => [...held]),
      observe: Stream.fromQueue(seen),
      ...options,
    });
    return { host, reconciled, failing, gates, held, seen };
  });

/** The names of what the host holds, sorted. */
const names = (held: ReadonlyArray<Held>) => Array.sort(Array.map(held, (item) => item.name), Order.String);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** Until `check` holds, for at most 15 seconds. */
const eventually = (check: () => boolean, reason: string) =>
  Effect.suspend(() => (check() ? Effect.void : Effect.fail(Waiting.make({ reason })))).pipe(
    Effect.retry(Schedule.spaced("25 millis").pipe(Schedule.upTo({ duration: "15 seconds" }))),
  );

/** `Host.run` of `host` against `api` for `networks`, until the scope closes; counts the token reads. */
const running = <R>(api: Api, host: Host.Host<R>, networks: ReadonlyArray<string> | Stream.Stream<ReadonlyArray<string>, HostError>) =>
  Effect.gen(function* () {
    const reads = { count: 0 };
    const token = Effect.sync(() => {
      reads.count += 1;
      return Redacted.make(`token-${reads.count}`);
    });
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the host under test, with its own connection.
    yield* Effect.forkScoped(Host.run(host).pipe(Effect.provide(Host.layer({ api: api.url, token, networks }))));
    return reads;
  });

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | HttpClientServices>) =>
  Effect.runPromise(effect.pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    Effect.provide([FetchHttpClient.layer, BunSocket.layerWebSocketConstructor, BunServices.layer]),
  ));

type HttpClientServices = Layer.Success<typeof FetchHttpClient.layer> | Layer.Success<typeof BunSocket.layerWebSocketConstructor>;

describe("Host.run", () => {
  test("says what it serves first, reconciles the Snapshot and each change, one at a time per instance and only the newest, and enrolls with a token read per request", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      yield* snapshot(api, "alpha", [assigned("main", 1, "Running", true), assigned("lobby", 1, "Stopped")]);
      const { host, reconciled, gates } = yield* memoryHost();
      const reads = yield* running(api, host, ["alpha"]);

      yield* eventually(() => reconciled.length >= 2, "the Snapshot was not reconciled");
      expect(Option.getOrUndefined(decodeJson(api.first.get("alpha") ?? ""))).toEqual({ _tag: "Capabilities", versions: { paper: ["26.3"], minestom: [] }, classes: [], memorySnapshot: false });
      yield* eventually(() => api.enrolled.length === 1, "main did not enroll");
      expect(api.enrolled[0]).toEqual({ network: "alpha", name: "main", body: { generation: 1 } });

      // While main's reconcile waits, three changes come: only the newest is reconciled after it.
      const release = yield* Latch.make();
      gates.set("main", release.await);
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 2, instance: assigned("main", 1, "Stopped") });
      yield* eventually(() => reconciled.length === 3, "the first change was not reconciled");
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 3, instance: assigned("main", 1, "Running") });
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 4, instance: assigned("main", 2, "Running") });
      // Another instance's queue does not wait for main's.
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 5, instance: assigned("lobby", 1, "Running") });
      yield* eventually(() => Array.some(reconciled, ({ instance }) => instance.name === "lobby" && instance.desired === "Running"), "lobby waited for main");
      gates.delete("main");
      yield* release.open;
      yield* eventually(() => Array.filter(reconciled, ({ instance }) => instance.name === "main").length === 3, "main's newest change was not reconciled");
      const main = Array.map(Array.filter(reconciled, ({ instance }) => instance.name === "main"), ({ instance }) => [instance.generation, instance.desired]);
      expect(main).toEqual([[1, "Running"], [1, "Stopped"], [2, "Running"]]);
      // The socket and each request read the token again.
      expect(reads.count).toBeGreaterThanOrEqual(2);
      expect(new Set(api.tokens).size).toBe(api.tokens.length);
    })), 30_000);

  test("tries a failing reconcile again with backoff until it succeeds, and a newer state replaces the one that failed", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      yield* snapshot(api, "alpha", [assigned("main", 1, "Running")]);
      const { host, reconciled, failing, held } = yield* memoryHost();
      failing.set("main", 2);
      yield* running(api, host, ["alpha"]);
      yield* eventually(() => Array.some(held, (item) => item.name === "main"), "main was never made");
      expect(reconciled.length).toBe(3);

      failing.set("main", 1_000);
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 2, instance: assigned("main", 1, "Stopped") });
      yield* eventually(() => reconciled.length >= 5, "the failing Stopped was not tried again");
      failing.set("main", 0);
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 3, instance: assigned("main", 2, "Running") });
      yield* eventually(() => Array.some(held, (item) => item.generation === 2), "the newer state did not replace the failing one");
    })), 30_000);

  test("posts what the host saw in batches, in order, and again until the API takes it", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      api.observeStatus.set("alpha", 503);
      const { host, seen } = yield* memoryHost();
      yield* running(api, host, ["alpha"]);
      yield* eventually(() => api.open.has("alpha"), "no socket");
      const states = ["Starting", "Running", "Stopped"] as const;
      for (const state of states) yield* Queue.offer(seen, { network: "alpha", observed: { name: "main", generation: 1, state } });
      yield* Effect.sleep("1 second");
      expect(api.posted).toEqual([]);
      api.observeStatus.delete("alpha");
      yield* eventually(() => api.posted.length > 0, "nothing posted");
      expect(api.posted).toEqual([{ network: "alpha", observed: Array.map(states, (state) => ({ name: "main", generation: 1, state })) }]);
    })), 30_000);

  test("removes an orphan only for a fresh Snapshot without it or a 403 NotGranted to its observations, never for a lost socket, a 5xx or an untagged 403", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      yield* snapshot(api, "alpha", [assigned("main", 1, "Running")]);
      // old in alpha, which still assigns it; stray in beta, which the host no longer names.
      const { host, reconciled, held, seen } = yield* memoryHost([
        { network: "alpha", name: "old", generation: 3 },
        { network: "beta", name: "stray", generation: 1 },
      ]);
      yield* snapshot(api, "alpha", [assigned("main", 1, "Running"), assigned("old", 3, "Running")]);
      // beta's socket is refused and its observations get a 403, but not as the API answers, as a proxy in between
      // might: the host keeps stray.
      api.observeStatus.set("beta", 403);
      yield* running(api, host, ["alpha"]);
      yield* eventually(() => Array.some(reconciled, ({ instance }) => instance.name === "old"), "old was not reconciled");
      // The socket to alpha is lost, and alpha answers 5xx: nothing goes.
      api.observeStatus.set("alpha", 502);
      api.close("alpha", 1011);
      yield* Effect.sleep("2 seconds");
      const gone = (name: string) => Array.some(reconciled, ({ instance }) => instance.name === name && instance.desired === "Gone");
      expect(gone("old")).toBe(false);
      expect(names(held)).toEqual(["main", "old", "stray"]);

      // A fresh Snapshot without old removes it, and the host says it is gone.
      api.observeStatus.delete("alpha");
      yield* snapshot(api, "alpha", [assigned("main", 1, "Running")]);
      api.close("alpha", 1011);
      yield* eventually(() => !Array.some(held, (item) => item.name === "old"), "old stayed");
      expect(Option.getOrUndefined(Array.findFirst(reconciled, ({ instance }) => instance.name === "old" && instance.desired === "Gone"))?.instance).toEqual({ name: "old", generation: 3, desired: "Gone" });
      yield* eventually(() => Array.some(api.posted, ({ observed }) => Array.some(observed, (item) => item.name === "old" && item.state === "Gone")), "old was not observed gone");
      expect(names(held)).toEqual(["main", "stray"]);

      expect(gone("stray")).toBe(false);
      // beta answers 403 NotGranted at last, here to what the host saw of stray: it neither grants the host nor runs
      // anything on it.
      api.observeBody.set("beta", `{"_tag":"NotGranted","network":"beta"}`);
      yield* Queue.offer(seen, { network: "beta", observed: { name: "stray", generation: 1, state: "Stopped" } });
      yield* eventually(() => !Array.some(held, (item) => item.name === "stray"), "stray stayed after a 403 NotGranted");
    })), 30_000);

  test("names why the API refused a socket: a network that does not grant the host", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      const logs: Array<string> = [];
      const capture = Logger.make(({ message }) => {
        logs.push(Array.join(Array.filter(Array.ensure(message), (part) => typeof part === "string"), " "));
      });
      api.observeBody.set("gamma", `{"_tag":"NotGranted","network":"gamma"}`);
      api.observeStatus.set("gamma", 403);
      const { host } = yield* memoryHost();
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the host under test, logging to the test.
      yield* running(api, host, ["gamma"]).pipe(Effect.provide(Logger.layer([capture])));
      yield* eventually(() => Array.some(logs, (line) => String.includes("The socket to gamma ended")(line)), "no socket ended");
      const ended = Array.findFirst(logs, (line) => String.includes("The socket to gamma ended")(line));
      expect(Option.getOrUndefined(ended)).toContain("403 NotGranted: gamma does not grant this host");
    })), 30_000);

  test("skips a message or an instance it cannot read with a warning, and never takes a skipped instance for an orphan", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      const { host, reconciled, held } = yield* memoryHost([{ network: "alpha", name: "newer", generation: 1 }]);
      // newer has a field of a newer API's spec the host cannot read; main it can.
      const main = yield* encodeToHost({ _tag: "Snapshot", network: "alpha", resourceVersion: 1, instances: [assigned("main", 1, "Running")] });
      api.snapshots.set("alpha", String.replace(`"instances":[`, `"instances":[{"name":"newer","generation":1,"desired":"Running","enroll":false,"spec":{"platform":"bedrock"}},`)(main));
      yield* running(api, host, ["alpha"]);
      yield* eventually(() => Array.some(reconciled, ({ instance }) => instance.name === "main"), "main was not reconciled");
      // A message it cannot read changes nothing; the next one still counts.
      api.sendText("alpha", `{"_tag":"Resized","instances":[]}`);
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 2, instance: assigned("main", 1, "Stopped") });
      yield* eventually(() => Array.some(reconciled, ({ instance }) => instance.name === "main" && instance.desired === "Stopped"), "the change after it was not reconciled");
      expect(Array.some(reconciled, ({ instance }) => instance.name === "newer")).toBe(false);
      expect(names(held)).toEqual(["main", "newer"]);
    })), 30_000);

  test("drops a removal of a generation older than the newest assigned", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      yield* snapshot(api, "alpha", [assigned("main", 2, "Running")]);
      const { host, reconciled } = yield* memoryHost();
      yield* running(api, host, ["alpha"]);
      yield* eventually(() => reconciled.length === 1, "main was not reconciled");
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 2, instance: assigned("main", 1, "Gone") });
      yield* api.send("alpha", { _tag: "Changed", resourceVersion: 3, instance: assigned("main", 2, "Stopped") });
      yield* eventually(() => reconciled.length === 2, "the newer change was not reconciled");
      yield* Effect.sleep("500 millis");
      expect(Array.map(reconciled, ({ instance }) => [instance.generation, instance.desired])).toEqual([[2, "Running"], [2, "Stopped"]]);
    })), 30_000);

  test("posts each network's observations on its own, and drops a batch the API refuses for good", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      api.granted.add("beta");
      const { host, seen } = yield* memoryHost();
      yield* running(api, host, ["alpha", "beta"]);
      yield* eventually(() => api.open.has("alpha") && api.open.has("beta"), "no sockets");
      // alpha does not answer: beta's observations go all the same.
      api.observeStatus.set("alpha", 503);
      yield* Queue.offer(seen, { network: "alpha", observed: { name: "main", generation: 1, state: "Starting" } });
      yield* Effect.sleep("300 millis");
      yield* Queue.offer(seen, { network: "beta", observed: { name: "main", generation: 1, state: "Running" } });
      yield* eventually(() => Array.some(api.posted, ({ network }) => network === "beta"), "beta waited for alpha");
      // alpha refuses the batch for good: it is dropped, and the next goes.
      api.observeStatus.set("alpha", 400);
      yield* Effect.sleep("1500 millis");
      api.observeStatus.delete("alpha");
      yield* Queue.offer(seen, { network: "alpha", observed: { name: "main", generation: 1, state: "Running" } });
      yield* eventually(() => Array.some(api.posted, ({ network }) => network === "alpha"), "alpha's next batch was not posted");
      expect(Array.filter(api.posted, ({ network }) => network === "alpha")).toEqual([{ network: "alpha", observed: [{ name: "main", generation: 1, state: "Running" }] }]);
    })), 30_000);

  test("posts a batch the API refuses for good again one observation at a time, and drops only those it refuses", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      api.unknownReasons.add("EulaNotAccepted");
      const { host, seen } = yield* memoryHost();
      yield* running(api, host, ["alpha"]);
      yield* eventually(() => api.open.has("alpha"), "no socket");
      const observed: ReadonlyArray<Observed> = [
        { name: "a", generation: 1, state: "Running" },
        { name: "b", generation: 1, state: "Failed", reason: "EulaNotAccepted" },
        { name: "c", generation: 1, state: "Stopped" },
      ];
      for (const one of observed) yield* Queue.offer(seen, { network: "alpha", observed: one });
      yield* eventually(() => api.posted.length >= 2, "the others were not posted");
      expect(api.posted).toEqual([{ network: "alpha", observed: [observed[0]] }, { network: "alpha", observed: [observed[2]] }]);
    })), 30_000);

  test("counts a reconcile that takes longer than its timeout as failed, and tries it again", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      yield* snapshot(api, "alpha", [assigned("main", 1, "Running")]);
      const { host, reconciled, gates, held } = yield* memoryHost([], { reconcileTimeout: "200 millis" });
      gates.set("main", Effect.never);
      yield* running(api, host, ["alpha"]);
      yield* eventually(() => reconciled.length === 1, "main was not reconciled");
      gates.delete("main");
      yield* eventually(() => Array.some(held, (item) => item.name === "main"), "main was not tried again");
      expect(reconciled.length).toBe(2);
    })), 30_000);

  test("opens and closes sockets as the set of networks changes", () =>
    run(Effect.gen(function* () {
      const api = yield* fakeApi;
      api.granted.add("alpha");
      api.granted.add("beta");
      const networks = yield* SubscriptionRef.make<ReadonlyArray<string>>(["alpha"]);
      const { host } = yield* memoryHost();
      yield* running(api, host, SubscriptionRef.changes(networks));
      yield* eventually(() => api.open.has("alpha") && !api.open.has("beta"), "alpha alone was not served");
      yield* SubscriptionRef.set(networks, ["beta", "Not A Network"]);
      yield* eventually(() => api.open.has("beta") && !api.open.has("alpha"), "the sockets did not follow the set");
    })), 30_000);
});
