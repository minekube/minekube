import { describe, expect, test } from "bun:test";
import { Array, Effect, Fiber, Layer, Schema, Stream, String } from "effect";
import { TestClock } from "effect/testing";
import { type ApiRequest, type ApiResponse, Connector, NoNetwork, ApiRefused } from "../src/Connector.ts";
import { type Managed, type Phase, type Spec } from "../src/Instances.ts";
import { Instances } from "../src/InstancesClient.ts";

const spec: Spec = { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } };

const managed = (resourceVersion: number, phase: Phase, extra: Partial<Managed> = {}): Managed => ({
  _tag: "Managed",
  name: "round-7",
  generation: 1,
  resourceVersion,
  revision: 1,
  spec,
  labels: {},
  desired: "Running",
  wake: "onRoute",
  priority: 0,
  phase,
  ...extra,
});

const JsonText = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeEffect(JsonText);
const decode = Schema.decodeEffect(JsonText);

/** An answer of the API: its status and its body, which the connector passes on as JSON. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
  /** The body as it is, for the API's plain-text refusals. */
  readonly text?: true;
  readonly retryAfter?: number;
}
const json = (status: number, body: unknown): Answer => ({ status, body });
const text = (status: number, body: string): Answer => ({ status, body, text: true });

/**
 * Why the real connector refuses `request` from a server in `network` (`proxied` in packages/connect/connector/src/api.rs),
 * or undefined: only the network's own instances, each path with its methods and query keys, `wait` at most 25.
 */
const refusal = (request: ApiRequest, network: string): string | undefined => {
  const [path, query = ""] = String.split(request.path, "?");
  const prefix = `/v1/networks/${network}/instances`;
  const rest = String.startsWith(prefix)(path) ? String.slice(path, prefix.length) : undefined;
  if (rest === undefined) return `only its own network's instances are open to a bundle (${path})`;
  const isList = rest === "";
  if (!isList && !/^\/[a-z0-9-]{1,64}$/u.test(rest)) return `not an instance's path: ${path}`;
  const keys = isList
    ? request.method === "GET" ? ["selector", "after", "wait"] : undefined
    : request.method === "GET" ? ["after", "wait"] : request.method === "DELETE" ? ["ifGeneration"] : ["PUT", "PATCH"].includes(request.method) ? [] : undefined;
  if (keys === undefined) return `not a method of that path: ${request.method}`;
  const params = new URLSearchParams(query);
  for (const [key, value] of params) {
    if (!keys.includes(key)) return `the query key ${key} is not one this path takes`;
    if (key === "wait" && Number(value) > 25) return "wait is at most 25";
  }
  return undefined;
};

/** A connector in `network` (none for undefined) whose API answers each request with `answer`, recording them. */
const connector = (answer: (request: ApiRequest) => Answer | Error, network: () => string | undefined = () => "dev") => {
  const asked: Array<ApiRequest> = [];
  const layer = Layer.succeed(Connector, Connector.of({
    network: Effect.suspend(() => {
      const name = network();
      return name === undefined ? Effect.fail(NoNetwork.make({})) : Effect.succeed(name);
    }),
    request: (request) =>
      Effect.suspend((): Effect.Effect<ApiResponse, NoNetwork | ApiRefused> => {
        const name = network();
        if (name === undefined) return Effect.fail(NoNetwork.make({}));
        const refused = refusal(request, name);
        if (refused !== undefined) return Effect.fail(ApiRefused.make({ reason: `a bundle may not ask the API for ${request.method} ${request.path}: ${refused}` }));
        asked.push(request);
        const answered = answer(request);
        if (answered instanceof Error) return Effect.fail(ApiRefused.make({ reason: answered.message }));
        const body = answered.text === true && typeof answered.body === "string" ? Effect.succeed(answered.body) : Effect.orDie(encode(answered.body));
        return Effect.map(body, (body): ApiResponse => ({
          status: answered.status,
          ...(answered.retryAfter === undefined ? {} : { retryAfter: answered.retryAfter }),
          body,
        }));
      }),
  }));
  return { asked, connector: layer, layer: Instances.layerSelf.pipe(Layer.provide(layer)) };
};

const run = <A, E>(effect: Effect.Effect<A, E, Instances>, layer: Layer.Layer<Instances>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
  Effect.runPromise(Effect.provide(effect, [layer, TestClock.layer()]));

const tagOf = (error: { readonly _tag: string }) => error._tag;

describe("Instances.layerSelf", () => {
  test("asks the connector for its network's instances, with the request as JSON", () => {
    const { asked, layer } = connector((request) => (request.method === "PUT" ? json(200, managed(3, "Pending")) : json(200, { resourceVersion: 3, instances: [managed(3, "Pending")] })));
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      const created = yield* instances.ensure("round-7", { spec, initially: "Stopped" });
      expect(created.resourceVersion).toBe(3);
      const listed = yield* instances.list({ matchLabels: { game: "bedwars" } });
      expect([listed.resourceVersion, listed.instances.length]).toEqual([3, 1]);
      expect(asked[0]).toMatchObject({ method: "PUT", path: "/v1/networks/dev/instances/round-7" });
      const sent = yield* decode(asked[0]?.body ?? "");
      expect(sent).toEqual({ spec, initially: "Stopped" });
      expect(asked[1]).toEqual({ method: "GET", path: "/v1/networks/dev/instances?selector=game%3Dbedwars" });
    }), layer);
  });

  test("asks for the network the server is in at each request", () => {
    const network: { now: string | undefined } = { now: "dev" };
    const { asked, layer } = connector(() => json(200, { resourceVersion: 0, instances: [] }), () => network.now);
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      yield* instances.list();
      network.now = "other";
      yield* instances.list();
      network.now = undefined;
      const none = yield* Effect.flip(instances.list());
      expect(Array.map(asked, ({ path }) => path)).toEqual(["/v1/networks/dev/instances", "/v1/networks/other/instances"]);
      expect([none._tag, none.message]).toEqual(["ApiError", "This server belongs to no network: start it with a connector and claim it, or admit it to one"]);
    }), layer);
  });

  test("tells refusals apart by their tag, three of them 403", () => {
    const answers: Record<string, Answer> = {
      nohost: json(403, { _tag: "NoHost", network: "dev", reason: "No host runs instances for this network: an admin grants one" }),
      full: json(403, { _tag: "OverQuota", reason: "This network may run 2 instances at once" }),
      theirs: json(403, { _tag: "Forbidden", reason: "another network" }),
      busy: json(423, { _tag: "Occupied", reason: "Players are on the instance busy" }),
      gone: json(404, { _tag: "NotFound", reason: "No such instance" }),
      // The API's refusal of a path that names no network is plain text.
      nowhere: text(404, "No such network"),
    };
    const { layer } = connector((request) => answers[String.split(request.path, "/").at(-1) ?? ""] ?? json(500, "?"));
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      const ensured = yield* Effect.forEach(["nohost", "full", "theirs"], (name) => Effect.flip(instances.ensure(name, { spec })), { concurrency: 1 });
      expect(Array.map(ensured, tagOf)).toEqual(["NoHost", "OverQuota", "ApiError"]);
      expect(ensured[2]?.message).toBe("Forbidden: another network");
      expect(ensured[0]?.message).toBe("dev has no host for instances yet: an admin grants one (mk hosts grant --network dev <host> ...)");
      const busy = yield* Effect.flip(instances.set("busy", { desired: "Stopped" }));
      const gone = yield* Effect.flip(instances.delete("gone"));
      const nowhere = yield* Effect.flip(instances.get("nowhere"));
      expect([busy._tag, gone._tag, nowhere._tag]).toEqual(["Occupied", "NotFound", "NotFound"]);
      // A name that is no DNS label is refused by the schema, before anything is sent.
      const invalid = yield* Effect.flip(instances.ensure("Not A Name", { spec }));
      expect(invalid._tag).toBe("ApiError");
    }), layer);
  });

  test("waits out a 429 and asks again; the connector's own refusal is an ApiError", () => {
    let calls = 0;
    const { layer } = connector((request) => {
      if (String.endsWith(request.path, "refused")) return new Error("too many requests in flight: at most 16 at once");
      calls += 1;
      if (calls === 1) return json(429, { _tag: "TooManyRequests", reason: "slow down" });
      return calls === 3 ? { ...json(429, { _tag: "TooManyRequests", reason: "slow down" }), retryAfter: 2 } : json(200, managed(4, "Ready"));
    });
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      const asking = yield* Effect.forkChild(instances.get("round-7"));
      yield* TestClock.adjust("9 seconds");
      expect(calls).toBe(1);
      // Without Retry-After, the API's window: 10 s.
      yield* TestClock.adjust("1 second");
      const record = yield* Fiber.join(asking);
      expect([calls, record._tag]).toEqual([2, "Managed"]);
      // With it, as the connector passes it on, as long as it says.
      const again = yield* Effect.forkChild(instances.get("round-7"));
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(again);
      expect(calls).toBe(4);
      const refused = yield* Effect.flip(instances.get("refused"));
      expect(refused.message).toBe("The connector refused the request: too many requests in flight: at most 16 at once");
    }), layer);
  });

  test("watches by long-poll and waits until ready, or fails with the instance", () => {
    const versions = [managed(5, "Pending"), managed(5, "Pending"), managed(6, "Starting"), managed(7, "Ready")];
    const { asked, layer } = connector((request) =>
      String.includes(request.path, "broken") ? json(200, managed(9, "Failed", { name: "broken", reason: "CrashLoop" })) : json(200, versions.shift() ?? managed(7, "Ready"))
    );
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      const waiting = yield* Effect.forkChild(instances.ready("round-7", "1 minute"));
      // A long-poll that answered without a change is asked again after a pause.
      yield* TestClock.adjust("1 second");
      const ready = yield* Fiber.join(waiting);
      expect(ready.resourceVersion).toBe(7);
      // The first as it is; then long-polls after the version seen, again when one answers without a change.
      expect(Array.map(asked, ({ path }) => path)).toEqual([
        "/v1/networks/dev/instances/round-7",
        "/v1/networks/dev/instances/round-7?after=5&wait=25",
        "/v1/networks/dev/instances/round-7?after=5&wait=25",
        "/v1/networks/dev/instances/round-7?after=6&wait=25",
      ]);
      const failed = yield* Effect.flip(instances.ready("broken", "1 minute"));
      expect([failed._tag, failed.message]).toEqual(["Failed", "The instance broken failed (CrashLoop)"]);
      const seen = yield* Stream.runCollect(Stream.take(instances.watch("broken"), 1));
      expect(Array.map(seen, (record) => record.phase)).toEqual(["Failed"]);
    }), layer);
  });

  test("is refused by its connector what the real one refuses: another network, a key or a wait it does not take", () => {
    const fake = connector(() => json(200, managed(5, "Ready")));
    const refused = (request: ApiRequest) =>
      Effect.gen(function* () {
        const server = yield* Connector;
        const error = yield* Effect.flip(server.request(request));
        return error._tag;
      });
    return Effect.runPromise(Effect.gen(function* () {
      const tags = yield* Effect.forEach([
        { method: "GET", path: "/v1/networks/other/instances" },
        { method: "GET", path: "/v1/networks/dev/instances?network=other" },
        { method: "GET", path: "/v1/networks/dev/instances/round-7?wait=26" },
        { method: "PUT", path: "/v1/networks/dev/instances" },
      ] as const, refused, { concurrency: 1 });
      expect(tags).toEqual(["ApiRefused", "ApiRefused", "ApiRefused", "ApiRefused"]);
      expect(fake.asked).toEqual([]);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    }).pipe(Effect.provide(fake.connector)));
  });

  test("ends a watch with Rejoined once the server is in another network, whose connector refuses the old one", () => {
    const networks = ["dev"];
    const { asked, layer } = connector(() => json(200, managed(5, "Starting")), () => networks[0]);
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      // The server joins another network once the watch has seen the instance.
      const watching = instances.watch("round-7").pipe(Stream.tap(() => Effect.sync(() => void (networks[0] = "other"))), Stream.runDrain);
      const rejoined = yield* Effect.flip(watching);
      expect([rejoined._tag, rejoined.message]).toEqual(["Rejoined", "The server joined another network (other) while it watched the instances of dev"]);
      expect(Array.map(asked, ({ path }) => path)).toEqual(["/v1/networks/dev/instances/round-7"]);
    }), layer);
  });

  test("ends a watch with Rejoined, not ApiError, when the server rejoins between its check and its long-poll", () => {
    // The network as each ask sees it: the watch's start, its first get, the check before the long-poll; then the
    // server is in another network, so the connector refuses the long-poll for the old one.
    let asks = 0;
    const { asked, layer } = connector(() => json(200, managed(5, "Starting")), () => (++asks <= 3 ? "dev" : "other"));
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      const rejoined = yield* Effect.flip(Stream.runDrain(instances.watch("round-7")));
      expect([rejoined._tag, rejoined.message]).toEqual(["Rejoined", "The server joined another network (other) while it watched the instances of dev"]);
      expect(Array.map(asked, ({ path }) => path)).toEqual(["/v1/networks/dev/instances/round-7"]);
    }), layer);
  });

  test("watches a selector's list from its resource version, an unchanged answer asked again after a pause, a list like the last one not shown", () => {
    const lists = [
      { resourceVersion: 4, instances: [managed(4, "Pending")] },
      { resourceVersion: 4, instances: [managed(4, "Pending")] },
      // Something else of the network changed: the list shows the same, so the watch does not show it again.
      { resourceVersion: 6, instances: [managed(4, "Pending")] },
      { resourceVersion: 9, instances: [] },
    ];
    const { asked, layer } = connector(() => json(200, lists.shift() ?? { resourceVersion: 9, instances: [] }));
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      const watching = yield* Effect.forkChild(Stream.runCollect(Stream.take(instances.watch({ selector: { matchLabels: { game: "bedwars" } } }), 2)));
      yield* TestClock.adjust("1 second");
      const seen = yield* Fiber.join(watching);
      // The instance is gone: a deletion is a change of the list too.
      expect(Array.map(seen, (list) => [list.resourceVersion, list.instances.length])).toEqual([[4, 1], [9, 0]]);
      expect(Array.map(asked, ({ path }) => path)).toEqual([
        "/v1/networks/dev/instances?selector=game%3Dbedwars",
        "/v1/networks/dev/instances?selector=game%3Dbedwars&after=4&wait=25",
        "/v1/networks/dev/instances?selector=game%3Dbedwars&after=4&wait=25",
        "/v1/networks/dev/instances?selector=game%3Dbedwars&after=6&wait=25",
      ]);
    }), layer);
  });

  test("gives up waiting after the timeout", () => {
    const { layer } = connector(() => json(200, managed(5, "Starting")));
    return run(Effect.gen(function* () {
      const instances = yield* Instances;
      const waiting = yield* Effect.forkChild(Effect.flip(instances.ready("round-7", "30 seconds")));
      yield* TestClock.adjust("30 seconds");
      const timeout = yield* Fiber.join(waiting);
      expect([timeout._tag, timeout.message]).toEqual(["Timeout", "The instance round-7 was not ready after 30s"]);
    }), layer);
  });
});
