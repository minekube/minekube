import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { Host } from "./host.ts";
import * as Instance from "./Instance.ts";

/** A runtime's host whose connector answers `instanceToken` with `signed`, recording the audiences it was asked for. */
const hostSigning = (signed: string | null) => {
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
});
