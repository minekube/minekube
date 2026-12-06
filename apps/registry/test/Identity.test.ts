import { describe, expect, it } from "bun:test";
import { isNetworkIssuer, issuerOf, type TrustRule } from "@minekube/network/Registry";
import { Array, DateTime, Effect, Layer, Redacted, Schema, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { Jwk, Jwks, Jwt } from "effect/jose";
import * as Identity from "../src/Identity.ts";

const crypto = Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
const run = <A, E>(effect: Effect.Effect<A, E, Signature.Signature | SecureRandom.SecureRandom>) =>
  Effect.runPromise(effect.pipe(Effect.provide(crypto)));

const Claims = Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, exp: Schema.Finite });
const now = () => Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000);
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

const reason = <A, R>(effect: Effect.Effect<A, Identity.Untrusted, R>) => effect.pipe(Effect.flip, Effect.map((error) => error.reason));
/** Why the rules refuse the token `signed` makes. */
const refusal = <E, R>(signed: Effect.Effect<string, E, R>, rules: ReadonlyArray<TrustRule>) =>
  Effect.flatMap(signed, (token) => reason(Identity.trusted(token, rules)));

describe("trusted", () => {
  it("lets in a token a rule covers, by prefix or exactly", () =>
    run(Effect.gen(function* () {
      const { jwks, token } = yield* cluster;
      const signed = yield* token();
      const prefix = yield* Identity.trusted(signed, [rule(jwks)]);
      expect(prefix.subject).toBe("system:serviceaccount:games:paper");
      const exact = yield* Identity.trusted(signed, [rule(jwks, { subject: "system:serviceaccount:games:paper", match: "exact" })]);
      expect(exact.rule.match).toBe("exact");
    })));

  it("refuses what no rule covers", () =>
    run(Effect.gen(function* () {
      const { jwks, token } = yield* cluster;
      const subject = yield* refusal(token({ sub: "system:serviceaccount:other:paper" }), [rule(jwks)]);
      expect(subject).toContain("subject");
      const audience = yield* refusal(token({ aud: "someone-else" }), [rule(jwks)]);
      expect(audience).toBe("the token's aud claim does not match the rules");
      const expired = yield* refusal(token({ exp: now() - 120 }), [rule(jwks)]);
      expect(expired).toBe("the token's exp claim has expired");
      const issuedElsewhere = yield* refusal(token({ iss: "https://elsewhere.example" }), [rule(jwks)]);
      expect(issuedElsewhere).toContain("no rule trusts tokens of this issuer");
      const garbage = yield* refusal(Effect.succeed("not-a-token"), [rule(jwks)]);
      expect(garbage).toContain("not a signed JWT");
      // An exact rule does not cover a longer subject.
      const longer = yield* refusal(token(), [rule(jwks, { subject: "system:serviceaccount:games:", match: "exact" })]);
      expect(longer).toContain("subject");
    })));

  it("refuses a token signed by another key of the same issuer name", () =>
    run(Effect.gen(function* () {
      const { jwks } = yield* cluster;
      const forger = yield* cluster;
      const forged = yield* refusal(forger.token(), [rule(jwks)]);
      expect(forged).toBe("the token's signature does not check out");
    })));

  it("asks only HTTPS issuers for their keys", () =>
    run(Effect.gen(function* () {
      const { token } = yield* cluster;
      const signed = yield* token({ iss: "http://cluster.example" });
      const plain = yield* reason(Identity.trusted(signed, [rule(undefined, { issuer: "http://cluster.example" })]));
      expect(plain).toContain("not HTTPS");
    })));
});

/** A server of a network: its Ed25519 key, its id (the public key in hex), and tokens it signs as `sub` with `kid`. */
const member = Effect.gen(function* () {
  const pair = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
  if (pair.publicKey.kty !== "OKP") return yield* Effect.die("not an Ed25519 key");
  const raw = Base64Url.decode(pair.publicKey.x);
  if (raw._tag !== "Success") return yield* Effect.die("not base64url");
  const id = Array.join(Array.map(Array.fromIterable(raw.success), (byte) => String.padStart(byte.toString(16), 2, "0")), "");
  const key = yield* Jwk.importPrivate(pair.privateKey, "EdDSA");
  const sign = (claims: { readonly iss: string; readonly sub?: string; readonly kid?: string }) =>
    Jwt.sign(Claims, { iss: claims.iss, sub: claims.sub ?? id, aud: "minekube", exp: now() + 60 }, key, { kid: claims.kid ?? id }).pipe(Effect.map(Redacted.value));
  return { id, sign };
});

describe("trusted, for another Minekube network's tokens", () => {
  const networkA = issuerOf("https://registry.example", "a");

  it("refuses a member that signs as another member", () =>
    run(Effect.gen(function* () {
      const a = yield* member;
      const b = yield* member;
      const jwks = { keys: [Identity.memberKey(a.id), Identity.memberKey(b.id)] };
      // B may join: an exact rule for B's id. A signs with its own key, but says it is B.
      const rules = [rule(jwks, { kind: "network", issuer: networkA, subject: b.id, match: "exact" })];
      const forged = yield* a.sign({ iss: networkA, sub: b.id });
      const refused = yield* reason(Identity.trusted(forged, rules));
      expect(refused).toBe("the token's subject is not the key that signed it");
      const own = yield* b.sign({ iss: networkA });
      const trusted = yield* Identity.trusted(own, rules);
      expect(trusted.subject).toBe(b.id);
    })));

  it("binds subject and key also for a plain rule whose issuer reads as a network's, as one stored before such rules were refused", () =>
    run(Effect.gen(function* () {
      const a = yield* member;
      const b = yield* member;
      const jwks = { keys: [Identity.memberKey(a.id), Identity.memberKey(b.id)] };
      const rules = [rule(jwks, { issuer: networkA, subject: b.id, match: "exact" })];
      const forged = yield* a.sign({ iss: networkA, sub: b.id });
      const refused = yield* reason(Identity.trusted(forged, rules));
      expect(refused).toBe("the token's subject is not the key that signed it");
      expect(Identity.bindsSigner(rules[0] ?? rule(jwks, {}))).toBe(true);
    })));

  it("binds subject and key only for a rule written as a network's", () =>
    run(Effect.gen(function* () {
      const a = yield* member;
      // An OpenID Connect issuer whose key ids happen to be instance ids: they name keys, not subjects.
      const lookalike = "https://issuer.example/tenants/a";
      const rules = [rule({ keys: [Identity.memberKey(a.id)] }, { issuer: lookalike, subject: "service-1", match: "exact" })];
      const token = yield* a.sign({ iss: lookalike, sub: "service-1" });
      const trusted = yield* Identity.trusted(token, rules);
      expect(trusted.subject).toBe("service-1");
    })));

  it("keeps a network's rule only as its registry writes the issuer, and with its keys from there", () => {
    const network = (issuer: string, extra: Partial<TrustRule> = {}): TrustRule => ({ kind: "network", issuer, audience: "beta", subject: "x", match: "exact", ...extra });
    expect(Identity.invalidRule(network(networkA))).toBeUndefined();
    expect(Identity.invalidRule(network("http://localhost:4776/n/dev"))).toBeUndefined();
    for (const variant of [`${networkA}/`, "https://registry.example/N/a", "https://registry.example/n/%61", "https://registry.example/prefix/n/a", "https://registry.example//n/a", "https://REGISTRY.example/n/a", "https://registry.example:443/n/a", "http://registry.example/n/a", `${networkA}?x`]) {
      expect(`${variant}: ${Identity.invalidRule(network(variant)) === undefined ? "kept" : "refused"}`).toBe(`${variant}: refused`);
    }
    expect(Identity.invalidRule(network(networkA, { jwks: { keys: [] } }))).toContain("from its registry");
    // Any other issuer's rule is kept as given.
    const plain = (issuer: string): TrustRule => ({ issuer, audience: "minekube", subject: "x", match: "exact", jwks: { keys: [] } });
    expect(Identity.invalidRule(plain("https://issuer.example/tenants/a"))).toBeUndefined();
    expect(Identity.invalidRule(plain("https://issuer.example/n"))).toBeUndefined();
    expect(Identity.invalidRule(plain("https://token.actions.githubusercontent.com"))).toBeUndefined();
    // Except one whose path ends in /n/<name>, in any spelling, on any host: written without the kind, a network's
    // rule would take any member's token for any subject.
    for (const issuer of [networkA, `${networkA}/`, "https://registry.example/N/a", "https://registry.example/n/%61", "https://registry.example//n/a", "https://registry.example/prefix/n/a", "https://issuer.example/n/a/", "http://localhost:4776/n/dev"]) {
      expect(`${issuer}: ${Identity.invalidRule(plain(issuer)) ?? "kept"}`).toContain("--network-issuer");
    }
  });

  it("knows a network's issuer by its path under the registry", () => {
    expect(isNetworkIssuer(networkA)).toBe(true);
    expect(isNetworkIssuer("http://localhost:4776/n/dev")).toBe(true);
    expect(isNetworkIssuer(issuer)).toBe(false);
    expect(isNetworkIssuer("https://token.actions.githubusercontent.com")).toBe(false);
  });
});

describe("a network's key set", () => {
  it("verifies a token an instance signed with its own key", () =>
    run(Effect.gen(function* () {
      // An instance id is its Ed25519 public key in hex, as iroh writes it.
      const pair = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
      if (pair.publicKey.kty !== "OKP") throw new Error("not an Ed25519 key");
      const raw = Base64Url.decode(pair.publicKey.x);
      if (raw._tag !== "Success") throw new Error("not base64url");
      const id = Array.join(Array.map(Array.fromIterable(raw.success), (byte) => String.padStart(byte.toString(16), 2, "0")), "");
      const key = yield* Jwk.importPrivate(pair.privateKey, "EdDSA");
      const networkIssuer = issuerOf("https://registry.example", "dev");
      const token = yield* Jwt.sign(Claims, { iss: networkIssuer, sub: id, aud: "my-api", exp: now() + 60 }, key, { kid: id });

      const keySet = yield* Schema.decodeEffect(Jwks.KeySet)({ keys: [Identity.memberKey(id)] });
      const verified = yield* Jwt.verifyWithKeySet(Claims, token, { issuer: networkIssuer, audience: "my-api", algorithms: ["EdDSA"] }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the network's key set this test built, for the one verification it checks.
        Effect.provide(Jwks.layerLocal(keySet).pipe(Layer.provideMerge(crypto))),
      );
      expect(verified.claims.sub).toBe(id);
    })));

  it("describes the issuer like a Kubernetes cluster does", () => {
    const issuerUrl = issuerOf("https://registry.example", "dev");
    expect(Identity.discovery(issuerUrl)).toEqual({
      issuer: "https://registry.example/n/dev",
      jwks_uri: "https://registry.example/n/dev/jwks",
      response_types_supported: ["id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["EdDSA"],
    });
  });
});
