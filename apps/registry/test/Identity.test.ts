import { describe, expect, it } from "bun:test";
import type { TrustRule } from "@minekube/network/Registry";
import { Effect, Layer, Redacted, Schema } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { Jwk, Jwks, Jwt } from "effect/jose";
import * as Identity from "../src/Identity.ts";

const crypto = Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
const run = <A, E>(effect: Effect.Effect<A, E, Signature.Signature | SecureRandom.SecureRandom>) =>
  Effect.runPromise(effect.pipe(Effect.provide(crypto)));

const Claims = Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, exp: Schema.Finite });
const now = () => Math.floor(Date.now() / 1000);
const issuer = "https://cluster.example/issuer";

/** An issuer with one ES256 key, and a token it signed. */
const cluster = Effect.gen(function* () {
  const pair = yield* Jwk.generateKeyPair({ algorithm: "ES256", kid: "cluster-1" });
  const key = yield* Jwk.importPrivate(pair.privateKey, "ES256");
  const token = (claims: Partial<typeof Claims.Type> = {}) =>
    Jwt.sign(Claims, { iss: issuer, sub: "system:serviceaccount:games:paper", aud: "minekube", exp: now() + 300, ...claims }, key).pipe(
      Effect.map(Redacted.value),
    );
  return { jwks: { keys: [pair.publicKey] }, token };
});

const rule = (jwks: TrustRule["jwks"], overrides: Partial<TrustRule> = {}): TrustRule => ({
  issuer,
  audience: "minekube",
  subject: "system:serviceaccount:games:",
  match: "prefix",
  ...(jwks === undefined ? {} : { jwks }),
  ...overrides,
});

const reason = <A>(effect: Effect.Effect<A, Identity.Untrusted, never>) =>
  Effect.runPromise(effect.pipe(Effect.flip, Effect.map((error) => error.reason)));

describe("trusted", () => {
  it("lets in a token a rule covers, by prefix or exactly", async () => {
    const { jwks, token } = await run(cluster);
    const signed = await run(token());
    const prefix = await Effect.runPromise(Identity.trusted(signed, [rule(jwks)]));
    expect(prefix.subject).toBe("system:serviceaccount:games:paper");
    const exact = await Effect.runPromise(Identity.trusted(signed, [rule(jwks, { subject: "system:serviceaccount:games:paper", match: "exact" })]));
    expect(exact.rule.match).toBe("exact");
  });

  it("refuses what no rule covers", async () => {
    const { jwks, token } = await run(cluster);
    expect(await reason(Identity.trusted(await run(token({ sub: "system:serviceaccount:other:paper" })), [rule(jwks)]))).toContain("subject");
    expect(await reason(Identity.trusted(await run(token({ aud: "someone-else" })), [rule(jwks)]))).toBe("the token's aud claim does not match the rules");
    expect(await reason(Identity.trusted(await run(token({ exp: now() - 120 })), [rule(jwks)]))).toBe("the token's exp claim has expired");
    expect(await reason(Identity.trusted(await run(token({ iss: "https://elsewhere.example" })), [rule(jwks)]))).toContain("no rule trusts tokens of this issuer");
    expect(await reason(Identity.trusted("not-a-token", [rule(jwks)]))).toContain("not a signed JWT");
    // An exact rule does not cover a longer subject.
    expect(await reason(Identity.trusted(await run(token()), [rule(jwks, { subject: "system:serviceaccount:games:", match: "exact" })]))).toContain("subject");
  });

  it("refuses a token signed by another key of the same issuer name", async () => {
    const { jwks } = await run(cluster);
    const forger = await run(cluster);
    expect(await reason(Identity.trusted(await run(forger.token()), [rule(jwks)]))).toBe("the token's signature does not check out");
  });

  it("asks only HTTPS issuers for their keys", async () => {
    const { token } = await run(cluster);
    const signed = await run(token({ iss: "http://cluster.example" }));
    expect(await reason(Identity.trusted(signed, [rule(undefined, { issuer: "http://cluster.example" })]))).toContain("not HTTPS");
  });
});

describe("a network's key set", () => {
  it("verifies a token an instance signed with its own key", async () => {
    // An instance id is its Ed25519 public key in hex, as iroh writes it.
    const pair = await run(Jwk.generateKeyPair({ algorithm: "EdDSA" }));
    if (pair.publicKey.kty !== "OKP") throw new Error("not an Ed25519 key");
    const raw = Base64Url.decode(pair.publicKey.x);
    if (raw._tag !== "Success") throw new Error("not base64url");
    const id = [...raw.success].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const key = await run(Jwk.importPrivate(pair.privateKey, "EdDSA"));
    const networkIssuer = Identity.issuerOf("https://registry.example", "dev");
    const token = await run(Jwt.sign(Claims, { iss: networkIssuer, sub: id, aud: "my-api", exp: now() + 60 }, key, { kid: id }));

    const verified = await Effect.runPromise(
      Jwt.verifyWithKeySet(Claims, token, { issuer: networkIssuer, audience: "my-api", algorithms: ["EdDSA"] }).pipe(
        Effect.provide(Jwks.layerLocal(await Effect.runPromise(Schema.decodeEffect(Jwks.KeySet)({ keys: [Identity.memberKey(id)] }))).pipe(
          Layer.provideMerge(crypto),
        )),
      ),
    );
    expect(verified.claims.sub).toBe(id);
  });

  it("describes the issuer like a Kubernetes cluster does", () => {
    const issuerUrl = Identity.issuerOf("https://registry.example", "dev");
    expect(Identity.discovery(issuerUrl)).toEqual({
      issuer: "https://registry.example/n/dev",
      jwks_uri: "https://registry.example/n/dev/jwks",
      response_types_supported: ["id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["EdDSA"],
    });
  });
});
