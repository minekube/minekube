import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { Host } from "./host.ts";
import * as Instance from "./Instance.ts";

/** A runtime's host whose connector answers `instanceToken` with `signed`, recording the audiences it was asked for. */
const hostSigning = (signed: string | null | Error) => {
  const asked: Array<string> = [];
  const host: Host = {
    getId: () => "test",
    getRevision: () => "1",
    getPreviousState: () => null,
    getGameTime: () => null,
    schedule: () => ({ close: () => undefined }),
    log: () => undefined,
    report: () => undefined,
    instanceToken: (audience) => {
      asked.push(audience);
      // The connector's refusal, as GraalJS hands over the exception Java throws.
      if (signed instanceof Error) throw signed;
      return signed;
    },
  };
  globalThis.__minekubeHost = host;
  return asked;
};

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
      hostSigning(new Error("java.lang.IllegalArgumentException: a token for the registry itself is not given out"));
      const failure = yield* Effect.flip(Instance.token({ audience: "https://registry.example" }));
      expect(failure._tag).toBe("TokenFailed");
      expect(failure.message).toContain("a token for the registry itself is not given out");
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
