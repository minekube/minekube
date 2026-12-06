import { describe, expect, it } from "bun:test";
import { Clock, Effect } from "effect";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import * as Caller from "./Caller.ts";

const issuer = "http://localhost:4776/n/dev";
const audience = "http://localhost:8787";
const lobby = "3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b";
const arena = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d";

interface Claims {
  readonly iss?: string;
  readonly aud?: string;
  readonly sub?: string;
  /** The header's key id; `null` for none. */
  readonly kid?: string | null;
  readonly labels?: unknown;
  /** Seconds since the epoch; `null` for none. */
  readonly iat?: number | null;
  readonly exp?: number;
}

/** Now, in seconds since the epoch, as JWTs count. */
const seconds = Effect.map(Clock.currentTimeMillis, (millis) => Math.floor(millis / 1000));

/** A network's key set with two servers' keys, and tokens the lobby signs with its key, as its connector does. */
const network = Effect.gen(function* () {
  const lobbyKeys = yield* Effect.promise(() => generateKeyPair("EdDSA", { extractable: true }));
  const arenaKeys = yield* Effect.promise(() => generateKeyPair("EdDSA", { extractable: true }));
  const lobbyJwk = yield* Effect.promise(() => exportJWK(lobbyKeys.publicKey));
  const arenaJwk = yield* Effect.promise(() => exportJWK(arenaKeys.publicKey));
  const keys = createLocalJWKSet({ keys: [{ ...lobbyJwk, kid: lobby, alg: "EdDSA", use: "sig" }, { ...arenaJwk, kid: arena, alg: "EdDSA", use: "sig" }] });
  const sign = (claims: Claims = {}) =>
    Effect.flatMap(seconds, (now) => Effect.promise(() => {
      const kid = claims.kid === undefined ? lobby : claims.kid;
      const jwt = new SignJWT(claims.labels === undefined ? {} : { labels: claims.labels })
        .setProtectedHeader(kid === null ? { alg: "EdDSA", typ: "JWT" } : { alg: "EdDSA", typ: "JWT", kid })
        .setIssuer(claims.iss ?? issuer)
        .setSubject(claims.sub ?? lobby)
        .setAudience(claims.aud ?? audience)
        .setExpirationTime(claims.exp ?? now + 300);
      const iat = claims.iat === undefined ? now : claims.iat;
      return (iat === null ? jwt : jwt.setIssuedAt(iat)).sign(lobbyKeys.privateKey);
    }));
  return { trust: { issuer, audience, keys }, sign };
});

const refused = (token: string, trust: Caller.Trust) => Effect.map(Effect.flip(Caller.verify(token, trust)), (error) => error.reason);

describe("the caller of the Worker", () => {
  it("is the server whose instance token verifies, with its labels, until the token runs out", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { trust, sign } = yield* network;
      const exp = (yield* seconds) + 300;
      const labeled = yield* sign({ labels: { stage: "lobby", "minekube.com/platform": "paper" }, exp });
      const caller = yield* Caller.verify(labeled, trust);
      expect(caller).toEqual({ instance: lobby, labels: { stage: "lobby", "minekube.com/platform": "paper" }, expiresAt: exp * 1000 });
      const plain = yield* sign({ exp });
      const unlabeled = yield* Caller.verify(plain, trust);
      expect(unlabeled).toEqual({ instance: lobby, labels: {}, expiresAt: exp * 1000 });
    })));

  it("is only the server whose key signed: a member that names another is nobody", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { trust, sign } = yield* network;
      const forged = yield* sign({ sub: arena });
      const asArena = yield* refused(forged, trust);
      expect(asArena).toBe("the token's subject is not the key that signed it");
      // Without a key id, either several keys could have signed, or the one that did is still not named.
      const unnamed = yield* sign({ kid: null });
      const withoutKid = yield* refused(unnamed, trust);
      expect(withoutKid).toBe("multiple matching keys found in the JSON Web Key Set");
    })));

  it("takes only fresh tokens: issued within 5 minutes, with the claims a connector writes", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { trust, sign } = yield* network;
      const now = yield* seconds;
      // A token a member made to last for years is still refused 5 minutes after it was made.
      const lasting = yield* sign({ iat: now - 600, exp: now + 10 * 365 * 86_400 });
      const old = yield* refused(lasting, trust);
      expect(old).toContain("iat");
      const undated = yield* sign({ iat: null });
      const noIat = yield* refused(undated, trust);
      expect(noIat).toContain("iat");
      // A token a member made to last for years, fresh: the Worker still ends its connection 5 minutes after it was made.
      const fresh = yield* sign({ iat: now, exp: now + 10 * 365 * 86_400 });
      const longLived = yield* Caller.verify(fresh, trust);
      expect(longLived.expiresAt).toBe((now + 300) * 1000);
      // Clocks differ a little: a token that ran out 10 seconds ago still counts.
      const late = yield* sign({ iat: now - 290, exp: now - 10 });
      const caller = yield* Caller.verify(late, trust);
      expect(caller.instance).toBe(lobby);
    })));

  it("is nobody with a token for another backend, from another network, expired, or none", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { trust, sign } = yield* network;
      const other = yield* network;
      const now = yield* seconds;
      const reasons = yield* Effect.all({
        audience: Effect.flatMap(sign({ aud: "https://other.example" }), (token) => refused(token, trust)),
        issuer: Effect.flatMap(sign({ iss: "http://localhost:4776/n/other" }), (token) => refused(token, trust)),
        expired: Effect.flatMap(sign({ iat: now - 200, exp: now - 60 }), (token) => refused(token, trust)),
        labels: Effect.flatMap(sign({ labels: "lobby" }), (token) => refused(token, trust)),
        none: refused("", trust),
        key: Effect.flatMap(sign({}), (token) => refused(token, other.trust)),
      }, { concurrency: "unbounded" });
      expect(reasons.audience).toContain("aud");
      expect(reasons.issuer).toContain("iss");
      expect(reasons.expired).toContain("exp");
      expect(reasons.labels).toBe("the token has no instance in it");
      expect(reasons.none).toBe("no token: connect with the instance token as the WebSocket's second protocol");
      expect(reasons.key).toContain("signature");
    })));

  it("finds the token in the WebSocket's protocols, after friends", () => {
    expect(Caller.tokenOf("friends, eyJ.a.b")).toBe("eyJ.a.b");
    expect(Caller.tokenOf("friends,eyJ.a.b")).toBe("eyJ.a.b");
    expect(Caller.tokenOf("chat, eyJ.a.b")).toBe("");
    expect(Caller.tokenOf("friends")).toBe("");
    expect(Caller.tokenOf(null)).toBe("");
  });
});
