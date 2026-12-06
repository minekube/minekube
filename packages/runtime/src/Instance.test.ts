import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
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
const completed = (answer: { readonly status: number; readonly body: string } | Error): JavaFuture<ApiAnswer> => ({
  whenComplete: (action) =>
    answer instanceof Error
      ? action(null, answer)
      : action({ getStatus: () => answer.status, getBody: () => answer.body }, null),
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
    })));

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
