import { describe, expect, it } from "bun:test";
import { verifier } from "@minekube/alchemy";
import { Effect } from "effect";
import { createLocalJWKSet } from "jose";
import * as Caller from "./Caller.ts";

// What a token proves is the verifier's (`packages/sdk/alchemy/test/TrustServers.test.ts`); this is how the Worker takes it.
const servers = verifier({ issuer: "http://localhost:4776/n/dev", audience: Effect.succeed("http://localhost:8787"), keys: createLocalJWKSet({ keys: [] }) });

describe("the caller of the Worker", () => {
  it("is nobody without a token", () =>
    Effect.runPromise(Effect.gen(function* () {
      const error = yield* Effect.flip(Caller.verify("", servers));
      expect(error.reason).toBe("no token: connect with the instance token as the WebSocket's second protocol");
    })));

  it("is nobody with a token that is no server's", () =>
    Effect.runPromise(Effect.gen(function* () {
      const error = yield* Effect.flip(Caller.verify("not.a.token", servers));
      expect(error._tag).toBe("Unauthorized");
    })));

  it("finds the token in the WebSocket's protocols, after friends", () => {
    expect(Caller.tokenOf("friends, eyJ.a.b")).toBe("eyJ.a.b");
    expect(Caller.tokenOf("friends,eyJ.a.b")).toBe("eyJ.a.b");
    expect(Caller.tokenOf("chat, eyJ.a.b")).toBe("");
    expect(Caller.tokenOf("friends")).toBe("");
    expect(Caller.tokenOf(null)).toBe("");
  });
});
