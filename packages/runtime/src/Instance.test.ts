import { afterEach, describe, expect, test } from "bun:test";
import type { EnsureRequest } from "@minekube/network/Instances";
import { Instances } from "@minekube/network/InstancesClient";
import { Effect, Fiber, Layer, Schema, Stream, String } from "effect";
import { TestClock } from "effect/testing";
import type { ApiAnswer, Host, JavaFuture } from "./host.ts";
import * as Instance from "./Instance.ts";

/** A runtime's host without a connector: each test overrides what its connector answers. */
const host = (overrides: Partial<Host>): Host => {
  const base: Host = {
    getId: () => "test",
    getRevision: () => "1",
    getPreviousState: () => null,
    getGameTime: () => null,
    schedule: () => ({ close: () => undefined }),
    log: () => undefined,
    report: () => undefined,
    instanceToken: () => null,
    instanceSelf: () => null,
    instanceNetwork: () => null,
    apiRequest: () => null,
  };
  const installed = { ...base, ...overrides };
  globalThis.__minekubeHost = installed;
  return installed;
};

/** A runtime's host whose connector answers `instanceToken` with `signed`, recording the audiences it was asked for. */
const hostSigning = (signed: string | null | Error) => {
  const asked: Array<string> = [];
  host({
    instanceToken: (audience) => {
      asked.push(audience);
      // The connector's refusal, as GraalJS hands over the exception Java throws.
      if (signed instanceof Error) throw signed;
      return signed;
    },
  });
  return asked;
};

/** A future as GraalJS hands over a `CompletableFuture`, completed with `answer` (or failed) once asked. */
const completed = (answer: { readonly status: number; readonly body: string; readonly retryAfter?: number } | Error): JavaFuture<ApiAnswer> => ({
  whenComplete: (action) =>
    answer instanceof Error
      ? action(null, answer)
      : action({ getStatus: () => answer.status, getRetryAfter: () => answer.retryAfter ?? -1, getBody: () => answer.body }, null),
  cancel: () => false,
});

afterEach(() => {
  globalThis.__minekubeHost = undefined;
});

describe("Instance.token", () => {
  test("is the token the connector signs for the audience", () =>
    Effect.runPromise(Effect.gen(function* () {
      const asked = hostSigning("header.claims.signature");
      const token = yield* Instance.token({ audience: "https://friends.example" });
      expect(token).toBe("header.claims.signature");
      expect(asked).toEqual(["https://friends.example"]);
    })));

  test("fails with NoNetwork when the server belongs to no network", () =>
    Effect.runPromise(Effect.gen(function* () {
      hostSigning(null);
      const failure = yield* Effect.flip(Instance.token({ audience: "https://friends.example" }));
      expect(failure._tag).toBe("NoNetwork");
      expect(failure.message).toContain("belongs to no network");
    })));

  test("asks the connector again each time, as tokens expire", () =>
    Effect.runPromise(Effect.gen(function* () {
      const asked = hostSigning("token");
      const once = Instance.token({ audience: "a" });
      yield* once;
      yield* once;
      expect(asked).toEqual(["a", "a"]);
    })));

  test("fails with TokenFailed, a typed error, when the connector refuses", () =>
    Effect.runPromise(Effect.gen(function* () {
      hostSigning(new Error("java.lang.IllegalArgumentException: a token for the API itself is not given out"));
      const failure = yield* Effect.flip(Instance.token({ audience: "https://api.example" }));
      expect(failure._tag).toBe("TokenFailed");
      expect(failure.message).toContain("a token for the API itself is not given out");
    })));

  test("refuses a blank audience before asking the connector", () =>
    Effect.runPromise(Effect.gen(function* () {
      const asked = hostSigning("token");
      const failure = yield* Effect.flip(Instance.token({ audience: "  " }));
      expect(failure._tag).toBe("TokenFailed");
      expect(failure.message).toContain("audience");
      expect(asked).toEqual([]);
    })));
});

describe("Instance.self", () => {
  test("is the managed instance the API said, with its kind and input", () =>
    Effect.runPromise(Effect.gen(function* () {
      host({ instanceSelf: () => '{"_tag":"Managed","name":"round-7","generation":3,"definition":"bedwars","input":{"map":"castle"}}' });
      const self = yield* Instance.self;
      expect(self).toEqual({ name: "round-7", generation: 3, definition: "bedwars", input: { map: "castle" } });
    })));

  test("fails with NotManaged on a server that joined its network itself, or runs no connector", () =>
    Effect.runPromise(Effect.gen(function* () {
      host({ instanceSelf: () => '{"_tag":"NotManaged"}' });
      const joined = yield* Effect.flip(Instance.self);
      expect(joined._tag).toBe("NotManaged");
      host({});
      const alone = yield* Effect.flip(Instance.self);
      expect(alone._tag).toBe("NotManaged");
    })));

  test("waits while the connector has not heard yet, as a woken server's bundles start before its control channel is up", () =>
    Effect.runPromise(Effect.gen(function* () {
      let asked = 0;
      host({
        instanceSelf: () => {
          asked++;
          return asked < 4 ? '{"_tag":"Unknown"}' : '{"_tag":"Managed","name":"lobby","generation":1}';
        },
      });
      const waiting = yield* Effect.forkChild(Instance.self);
      yield* TestClock.adjust("1 second");
      const self = yield* Fiber.join(waiting);
      expect(self).toEqual({ name: "lobby", generation: 1 });
      expect(asked).toBe(4);
    }).pipe(Effect.provide(TestClock.layer()))));

  test("fails with SelfUnknown when the connector has not heard within 10 seconds", () =>
    Effect.runPromise(Effect.gen(function* () {
      host({ instanceSelf: () => '{"_tag":"Unknown"}' });
      const waiting = yield* Effect.forkChild(Effect.flip(Instance.self));
      yield* TestClock.adjust("9 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("2 seconds");
      const failure = yield* Fiber.join(waiting);
      expect(failure._tag).toBe("SelfUnknown");
    }).pipe(Effect.provide(TestClock.layer()))));
});

describe("Instance.network", () => {
  test("is the network the connector is in now, asked again each time", () =>
    Effect.runPromise(Effect.gen(function* () {
      const networks = ["dev", "other"];
      host({ instanceNetwork: () => networks.shift() ?? null });
      const first = yield* Instance.network;
      // A rejoin into another network: the next answer is that one.
      const second = yield* Instance.network;
      expect([first, second]).toEqual(["dev", "other"]);
      const none = yield* Effect.flip(Instance.network);
      expect(none._tag).toBe("NoNetwork");
    })));

  test("fails with NoNetwork without a connector", () =>
    Effect.runPromise(Effect.gen(function* () {
      host({});
      const none = yield* Effect.flip(Instance.network);
      expect(none._tag).toBe("NoNetwork");
    })));
});

describe("Instance.apiRequest", () => {
  test("is the API's answer to the request the connector signed", () =>
    Effect.runPromise(Effect.gen(function* () {
      const asked: Array<[string, string, string | null]> = [];
      host({
        apiRequest: (method, path, body) => {
          asked.push([method, path, body]);
          return completed({ status: 200, body: "[]" });
        },
      });
      const listed = yield* Instance.apiRequest({ method: "GET", path: "/v1/networks/dev/instances" });
      expect(listed).toEqual({ status: 200, body: "[]" });
      yield* Instance.apiRequest({ method: "PATCH", path: "/v1/networks/dev/instances/round-7", body: '{"desired":"Stopped"}' });
      expect(asked).toEqual([
        ["GET", "/v1/networks/dev/instances", null],
        ["PATCH", "/v1/networks/dev/instances/round-7", '{"desired":"Stopped"}'],
      ]);
    })));

  test("gives a refusal of the API as its answer, not as a failure", () =>
    Effect.runPromise(Effect.gen(function* () {
      host({ apiRequest: () => completed({ status: 403, body: "Forbidden" }) });
      const answer = yield* Instance.apiRequest({ method: "DELETE", path: "/v1/networks/dev/instances/round-7" });
      expect(answer.status).toBe(403);
      host({ apiRequest: () => completed({ status: 429, retryAfter: 3, body: "{}" }) });
      const tooMany = yield* Instance.apiRequest({ method: "GET", path: "/v1/networks/dev/instances" });
      expect(tooMany).toEqual({ status: 429, retryAfter: 3, body: "{}" });
    })));

  test("cancels the request in the connector when its fiber is interrupted, freeing its place", () =>
    Effect.runPromise(Effect.gen(function* () {
      const cancelled: Array<boolean> = [];
      host({
        // A long-poll the API holds: no answer comes.
        apiRequest: () => ({ whenComplete: () => undefined, cancel: (mayInterrupt) => cancelled.push(mayInterrupt) > 0 }),
      });
      const polling = yield* Effect.forkChild(Instance.apiRequest({ method: "GET", path: "/v1/networks/dev/instances/round-7?after=3&wait=25" }));
      yield* Effect.yieldNow;
      expect(cancelled).toEqual([]);
      yield* Fiber.interrupt(polling);
      expect(cancelled).toEqual([false]);
    })));

  test("through the connector Instances uses, queues long-polls past the server's 8 instead of failing", () =>
    Effect.runPromise(Effect.gen(function* () {
      const sent: Array<string> = [];
      const cancelled: Array<string> = [];
      host({
        // Long-polls the API holds: no answer comes until they are cancelled.
        apiRequest: (_method, path) => {
          sent.push(path);
          return { whenComplete: () => undefined, cancel: () => cancelled.push(path) > 0 };
        },
      });
      const poll = (round: number) => Instance.connector.request({ method: "GET", path: `/v1/networks/dev/instances/round-${round}?after=3&wait=25` });
      // A lobby awaits nine rounds at once.
      const polls = yield* Effect.forEach(Array.from({ length: 9 }, (_, round) => round + 1), (round) => Effect.forkChild(poll(round)), { concurrency: 1 });
      yield* TestClock.adjust("1 second");
      expect(sent.length).toBe(8);
      expect(polls[8]?.pollUnsafe()).toBeUndefined();
      // The first is answered or given up: the ninth goes out.
      const [first, ...rest] = polls;
      if (first !== undefined) yield* Fiber.interrupt(first);
      yield* TestClock.adjust("1 second");
      expect([sent.length, sent[8], cancelled]).toEqual([9, "/v1/networks/dev/instances/round-9?after=3&wait=25", ["/v1/networks/dev/instances/round-1?after=3&wait=25"]]);
      yield* Effect.forEach(rest, Fiber.interrupt, { concurrency: 1 });
    }).pipe(Effect.provide(TestClock.layer()))));

  test("asks again while the server's other bundles hold every long-poll, and fails at once on any other refusal", () =>
    Effect.runPromise(Effect.gen(function* () {
      let asked = 0;
      host({
        apiRequest: (_method, path) => {
          asked += 1;
          if (String.includes(path, "other")) throw new Error("a bundle may not ask the API for GET: only its own network's instances are open to a bundle");
          if (asked <= 2) throw new Error("a bundle may not ask the API: too many long-polls in flight: at most 8 at once");
          return completed({ status: 200, body: "{}" });
        },
      });
      const waiting = yield* Effect.forkChild(Instance.connector.request({ method: "GET", path: "/v1/networks/dev/instances?after=3&wait=25" }));
      yield* TestClock.adjust("200 millis");
      expect(asked).toBe(1);
      yield* TestClock.adjust("300 millis");
      const answer = yield* Fiber.join(waiting);
      expect([asked, answer.status]).toEqual([3, 200]);
      const refused = yield* Effect.flip(Instance.connector.request({ method: "GET", path: "/v1/networks/other/instances?after=3&wait=25" }));
      expect([refused._tag, asked]).toEqual(["ApiRefused", 4]);
    }).pipe(Effect.provide(TestClock.layer()))));

  test("fails with ApiRefused when the connector refuses to send it", () =>
    Effect.runPromise(Effect.gen(function* () {
      host({
        apiRequest: () => {
          throw new Error("a bundle may not ask the API for GET /v1/networks/other/instances: only its own network's instances are open to a bundle");
        },
      });
      const failure = yield* Effect.flip(Instance.apiRequest({ method: "GET", path: "/v1/networks/other/instances" }));
      expect(failure._tag).toBe("ApiRefused");
      expect(failure.message).toContain("only its own network");
    })));

  test("fails with NoNetwork in no network, and ApiUnreachable when no answer came", () =>
    Effect.runPromise(Effect.gen(function* () {
      host({});
      const none = yield* Effect.flip(Instance.apiRequest({ method: "GET", path: "/v1/networks/dev/instances" }));
      expect(none._tag).toBe("NoNetwork");
      host({ apiRequest: () => completed(new Error("connection refused")) });
      const lost = yield* Effect.flip(Instance.apiRequest({ method: "GET", path: "/v1/networks/dev/instances" }));
      expect(lost._tag).toBe("ApiUnreachable");
      expect(lost.message).toContain("connection refused");
    })));
});

describe("Instance.define", () => {
  const Bedwars = Instance.define("bedwars", {
    input: Schema.Struct({ map: Schema.Literals(["castle", "desert"]), teams: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 8 })) }),
    spec: { platform: "minestom", version: "2026.12.05a-26.2", resources: { memoryMiB: 1024 }, startWithin: 60 },
    labels: { game: "bedwars" },
  });

  /** Instances that answer every ensure with a record of what they were asked, and record the requests. */
  const instances = () => {
    const asked: Array<readonly [string, EnsureRequest]> = [];
    const layer = Layer.succeed(Instances, Instances.of({
      ensure: (name, request) =>
        Effect.sync(() => {
          asked.push([name, request]);
          return {
            _tag: "Managed" as const,
            name,
            generation: 1,
            resourceVersion: 1,
            revision: 1,
            spec: request.spec,
            labels: request.labels ?? {},
            desired: request.initially ?? "Running",
            wake: request.wake ?? "onRoute",
            phase: "Pending" as const,
          };
        }),
      get: () => Effect.die("unused"),
      list: () => Effect.die("unused"),
      set: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      watch: () => Stream.die("unused"),
      ready: () => Effect.die("unused"),
    }));
    return { asked, layer };
  };

  test("ensures an instance of the kind with its input encoded, its default spec and labels, and the overrides", () => {
    const { asked, layer } = instances();
    return Effect.runPromise(Effect.gen(function* () {
      const created = yield* Bedwars.ensure("bedwars-1", { map: "castle", teams: 4 });
      expect(created.spec.definition).toBe("bedwars");
      yield* Bedwars.ensure("bedwars-2", { map: "desert", teams: 2 }, { spec: { resources: { memoryMiB: 2048 } }, labels: { mode: "duo" }, initially: "Stopped" });
      expect(asked).toEqual([
        ["bedwars-1", {
          spec: { platform: "minestom", version: "2026.12.05a-26.2", resources: { memoryMiB: 1024 }, startWithin: 60, definition: "bedwars", input: { map: "castle", teams: 4 } },
          labels: { game: "bedwars" },
        }],
        ["bedwars-2", {
          spec: { platform: "minestom", version: "2026.12.05a-26.2", resources: { memoryMiB: 2048 }, startWithin: 60, definition: "bedwars", input: { map: "desert", teams: 2 } },
          labels: { game: "bedwars", mode: "duo" },
          initially: "Stopped",
        }],
      ]);
    }).pipe(Effect.provide(layer)));
  });

  test("refuses an input its schema does not take, before anything is sent", () => {
    const { asked, layer } = instances();
    return Effect.runPromise(Effect.gen(function* () {
      // The type allows any number of teams; the schema allows 2 to 8.
      const failure = yield* Effect.flip(Bedwars.ensure("bedwars-1", { map: "castle", teams: 12 }));
      expect(failure._tag).toBe("InvalidInput");
      expect(failure.message).toContain("The input of bedwars does not fit its schema");
      expect(asked).toEqual([]);
    }).pipe(Effect.provide(layer)));
  });

  test("decodes the input its instance was ensured with, in the instance's bundle", () =>
    Effect.runPromise(Effect.gen(function* () {
      host({ instanceSelf: () => '{"_tag":"Managed","name":"bedwars-1","generation":1,"definition":"bedwars","input":{"map":"castle","teams":4}}' });
      const input = yield* Bedwars.input;
      expect(input).toEqual({ map: "castle", teams: 4 });

      host({ instanceSelf: () => '{"_tag":"Managed","name":"skywars-1","generation":1,"definition":"skywars","input":{}}' });
      const other = yield* Effect.flip(Bedwars.input);
      expect([other._tag, other.message]).toEqual(["WrongDefinition", "This instance is a skywars, not a bedwars"]);

      host({ instanceSelf: () => '{"_tag":"Managed","name":"lobby","generation":1}' });
      const none = yield* Effect.flip(Bedwars.input);
      expect(none.message).toBe("This instance is of no kind, not a bedwars");

      host({ instanceSelf: () => '{"_tag":"Managed","name":"bedwars-1","generation":1,"definition":"bedwars","input":{"map":"jungle","teams":4}}' });
      const invalid = yield* Effect.flip(Bedwars.input);
      expect(invalid._tag).toBe("InvalidInput");

      host({ instanceSelf: () => '{"_tag":"NotManaged"}' });
      const joined = yield* Effect.flip(Bedwars.input);
      expect(joined._tag).toBe("NotManaged");
    })));
});
