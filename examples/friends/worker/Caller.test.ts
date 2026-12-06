import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import * as Caller from "./Caller.ts";

const issuer = "http://localhost:4776/n/dev";
const audience = "http://localhost:8787";
const instance = "3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b";

/** A network's key set with one server's key, and tokens signed with that key, as the connector signs them. */
const network = Effect.promise(() => generateKeyPair("EdDSA", { extractable: true })).pipe(
  Effect.flatMap(({ privateKey, publicKey }) =>
    Effect.map(Effect.promise(() => exportJWK(publicKey)), (jwk) => ({
      trust: { issuer, audience, keys: createLocalJWKSet({ keys: [{ ...jwk, kid: instance, alg: "EdDSA", use: "sig" }] }) },
      sign: (claims: { readonly iss?: string; readonly aud?: string; readonly labels?: unknown; readonly expiresIn?: string }) =>
        Effect.promise(() =>
          new SignJWT(claims.labels === undefined ? {} : { labels: claims.labels })
            .setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: instance })
            .setIssuer(claims.iss ?? issuer)
            .setSubject(instance)
            .setAudience(claims.aud ?? audience)
            .setIssuedAt()
            .setExpirationTime(claims.expiresIn ?? "5m")
            .sign(privateKey)),
    }))),
);

const refused = (token: string, trust: Caller.Trust) => Effect.map(Effect.flip(Caller.verify(token, trust)), (error) => error.reason);

describe("the caller of the Worker", () => {
  it("is the server whose instance token verifies, with its labels", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { trust, sign } = yield* network;
      const labeled = yield* sign({ labels: { stage: "lobby", "minekube.com/platform": "paper" } });
      const caller = yield* Caller.verify(labeled, trust);
      expect(caller).toEqual({ instance, labels: { stage: "lobby", "minekube.com/platform": "paper" } });
      const plain = yield* sign({});
      const unlabeled = yield* Caller.verify(plain, trust);
      expect(unlabeled).toEqual({ instance, labels: {} });
    })));

  it("is nobody with a token for another backend, from another network, expired, or none", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { trust, sign } = yield* network;
      const other = yield* network;
      const reasons = yield* Effect.all({
        audience: Effect.flatMap(sign({ aud: "https://other.example" }), (token) => refused(token, trust)),
        issuer: Effect.flatMap(sign({ iss: "http://localhost:4776/n/other" }), (token) => refused(token, trust)),
        expired: Effect.flatMap(sign({ expiresIn: "-1m" }), (token) => refused(token, trust)),
        labels: Effect.flatMap(sign({ labels: "lobby" }), (token) => refused(token, trust)),
        none: refused("", trust),
        key: Effect.flatMap(sign({}), (token) => refused(token, other.trust)),
      }, { concurrency: "unbounded" });
      expect(reasons.audience).toContain("aud");
      expect(reasons.issuer).toContain("iss");
      expect(reasons.expired).toContain("exp");
      expect(reasons.labels).toBe("the token has no instance in it");
      expect(reasons.none).toBe("no token: connect with ?token=<instance token>");
      expect(reasons.key).toContain("signature");
    })));
});
