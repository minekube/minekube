import { describe, expect, it } from "bun:test";
import type { OidcRule } from "@minekube/network/Access";
import * as Hosts from "@minekube/network/Hosts";
import { isNetworkIssuer, issuerOf } from "@minekube/network/Registry";
import { Array, DateTime, Effect, Layer, Redacted, Schema, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { Jwk, Jwks, Jwt } from "effect/jose";
import * as Identity from "../src/Identity.ts";

const crypto = Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
const run = <A, E>(effect: Effect.Effect<A, E, Signature.Signature | SecureRandom.SecureRandom>) =>
  Effect.runPromise(effect.pipe(Effect.provide(crypto)));

const Claims = Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, exp: Schema.Finite });
const MemberClaims = Schema.Struct({ ...Claims.fields, iat: Schema.Finite });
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

const rule = (jwks: Identity.TokenRule["jwks"], overrides: Partial<Identity.TokenRule> = {}): Identity.TokenRule => ({
  issuer,
  audience: "minekube",
  subject: "system:serviceaccount:games:",
  match: "prefix",
  ...(jwks === undefined ? {} : { jwks }),
  ...overrides,
});

const reason = <A, R>(effect: Effect.Effect<A, Identity.Untrusted, R>) => effect.pipe(Effect.flip, Effect.map((error) => error.reason));
/** Why the rules refuse the token `signed` makes. */
const refusal = <E, R>(signed: Effect.Effect<string, E, R>, rules: ReadonlyArray<Identity.TokenRule>) =>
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
      // A prefix that ends inside a part of the subject covers nothing (repo:acme would cover repo:acme-evil), and is
      // never kept.
      const undelimited = yield* refusal(token(), [rule(jwks, { subject: "system:serviceaccount:gam" })]);
      expect(undelimited).toContain("subject");
      expect(Identity.invalidRule({ issuer, subjectPrefix: "repo:acme" })).toContain("must end with : or /");
      expect(Identity.invalidRule({ issuer, subjectPrefix: "repo:acme/" })).toBeUndefined();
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
  const sign = (claims: { readonly iss: string; readonly sub?: string; readonly kid?: string; readonly lifetime?: number }) =>
    Jwt.sign(MemberClaims, { iss: claims.iss, sub: claims.sub ?? id, aud: "minekube", iat: now(), exp: now() + (claims.lifetime ?? 60) }, key, { kid: claims.kid ?? id }).pipe(Effect.map(Redacted.value));
  return { id, sign };
});

describe("trusted, for another Minekube network's tokens", () => {
  const networkA = issuerOf("https://api.example", "a");

  it("refuses a member that signs as another member", () =>
    run(Effect.gen(function* () {
      const a = yield* member;
      const b = yield* member;
      const jwks = { keys: [Identity.memberKey(a.id), Identity.memberKey(b.id)] };
      // B may join: an exact rule for B's id. A signs with its own key, but says it is B. (Rules for a network's issuer are
      // refused today; an operator's would still be bound.)
      const rules = [rule(jwks, { issuer: networkA, subject: b.id, match: "exact" })];
      const forged = yield* a.sign({ iss: networkA, sub: b.id });
      const refused = yield* reason(Identity.trusted(forged, rules));
      expect(refused).toBe("the token's subject is not the key that signed it");
      const own = yield* b.sign({ iss: networkA });
      const trusted = yield* Identity.trusted(own, rules);
      expect(trusted.subject).toBe(b.id);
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

  it("refuses an OIDC rule whose issuer reads as a network's, in any spelling, on any host", () => {
    const plain = (issuer: string): OidcRule => ({ issuer, subject: "x", jwks: { keys: [] } });
    expect(Identity.invalidRule(plain("https://issuer.example/tenants/a"))).toBeUndefined();
    expect(Identity.invalidRule(plain("https://issuer.example/n"))).toBeUndefined();
    expect(Identity.invalidRule(plain("https://token.actions.githubusercontent.com"))).toBeUndefined();
    // Any issuer whose path ends in /n/<name>: a role for a network's servers is given to servers:<network>, which lets in
    // only the server whose key signed the token, never any member's.
    for (const issuer of [networkA, `${networkA}/`, "https://api.example/N/a", "https://api.example/n/%61", "https://api.example//n/a", "https://api.example/prefix/n/a", "https://issuer.example/n/a/", "http://localhost:4776/n/dev"]) {
      expect(`${issuer}: ${Identity.invalidRule(plain(issuer)) ?? "kept"}`).toContain("servers:<network>");
    }
  });

  it("takes OIDC rules as token rules, with the default audience", () => {
    expect(Identity.tokenRule({ id: "ci", rule: { issuer, subject: "repo:a/b" } })).toEqual({ id: "ci", issuer, audience: "minekube", subject: "repo:a/b", match: "exact" });
    expect(Identity.tokenRule({ id: "k8s", rule: { issuer, audience: "x", subjectPrefix: "system:", labels: { game: "a" } } })).toEqual({
      id: "k8s", issuer, audience: "x", subject: "system:", match: "prefix", labels: { game: "a" },
    });
  });

  it("knows whether a replaced rule takes the same tokens", () => {
    const base: OidcRule = { issuer, subject: "a" };
    expect(Identity.sameTokens(base, { ...base, audience: "minekube", labels: { game: "x" } })).toBe(true);
    expect(Identity.sameTokens(base, { ...base, audience: "other" })).toBe(false);
    expect(Identity.sameTokens(base, { issuer, subjectPrefix: "a" })).toBe(false);
    expect(Identity.sameTokens(base, { ...base, subject: "b" })).toBe(false);
  });

  it("knows a network's issuer by its path under the API", () => {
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
      const networkIssuer = issuerOf("https://api.example", "dev");
      const token = yield* Jwt.sign(Claims, { iss: networkIssuer, sub: id, aud: "my-api", exp: now() + 60 }, key, { kid: id });

      const keySet = yield* Schema.decodeEffect(Jwks.KeySet)({ keys: [Identity.memberKey(id)] });
      const verified = yield* Jwt.verifyWithKeySet(Claims, token, { issuer: networkIssuer, audience: "my-api", algorithms: ["EdDSA"] }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the network's key set this test built, for the one verification it checks.
        Effect.provide(Jwks.layerLocal(keySet).pipe(Layer.provideMerge(crypto))),
      );
      expect(verified.claims.sub).toBe(id);
    })));

  it("describes the issuer like a Kubernetes cluster does", () => {
    const issuerUrl = issuerOf("https://api.example", "dev");
    expect(Identity.discovery(issuerUrl)).toEqual({
      issuer: "https://api.example/n/dev",
      jwks_uri: "https://api.example/n/dev/jwks",
      response_types_supported: ["id_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["EdDSA"],
    });
  });
});

describe("memberToken", () => {
  const origin = "https://api.example";
  const play = issuerOf(origin, "play");
  const accepting = (ids: ReadonlyArray<string>, audience = "minekube") => ({ origin, audience, members: () => Effect.succeed(ids) });
  /** Why the token `signed` makes is refused. */
  const refusedBy = <E>(signed: Effect.Effect<string, E, Signature.Signature | SecureRandom.SecureRandom>, options: ReturnType<typeof accepting>, expected: string) =>
    Effect.flatMap(signed, (token) => Effect.flatMap(reason(Identity.memberToken(token, options)), (why) => Effect.sync(() => expect(why).toBe(expected))));

  it("names the member whose key signed a token of a network on this API", () =>
    run(Effect.gen(function* () {
      const a = yield* member;
      const b = yield* member;
      const signed = yield* a.sign({ iss: play });
      const named = yield* Identity.memberToken(signed, { origin, audience: "minekube", members: (network) => Effect.succeed(network === "play" ? [a.id, b.id] : []) });
      expect(named).toEqual({ network: "play", id: a.id });
    })));

  it("refuses a member that signs as another, a token of another API or none of a network, a server let go, the wrong audience and a token for longer than a member signs one", () =>
    run(Effect.gen(function* () {
      const a = yield* member;
      const b = yield* member;
      const both = accepting([a.id, b.id]);
      yield* refusedBy(a.sign({ iss: play, sub: b.id }), both, "the token's subject is not the key that signed it");
      yield* refusedBy(a.sign({ iss: issuerOf("https://other.example", "play") }), both, "the token is not one of a network on this API");
      yield* refusedBy(a.sign({ iss: issuer }), both, "the token is not one of a network on this API");
      yield* refusedBy(a.sign({ iss: play }), accepting([b.id]), "no key of the issuer matches the token");
      yield* refusedBy(a.sign({ iss: play }), accepting([a.id], "minekube-login"), "the token's aud claim does not match the rules");
      yield* refusedBy(a.sign({ iss: play, lifetime: 3600 }), both, "the token lives longer than 10 minutes: a member signs a new one");
    })));
});

describe("a host's token", () => {
  const origin = "https://api.example";
  const host = "system:serviceaccount:cloud-games-prod:cloud-games-host";

  /** A host with a key the API knows, and tokens it signs. */
  const enrolled = Effect.gen(function* () {
    const { publicKey, secret } = yield* Hosts.generateKey;
    return { publicKey, secret, signing: { host, origin, secret } satisfies Hosts.Signing };
  });
  /** The token as its bearer shows it. */
  const bearer = (signing: Hosts.Signing) => Effect.map(Hosts.token(signing), Redacted.value);
  /** A token of `host` that `key` signs, with claims `Signing` would not make. */
  const signedBy = <S extends Schema.Struct<Schema.Struct.Fields>>(key: Jwk.PrivateKey, claims: S, payload: S["Type"]) =>
    Effect.map(Jwt.sign(claims, payload, key, { kid: host }), Redacted.value);
  const proving = (signing: Hosts.Signing, purpose: "enroll" | "rotate", bind: string) => Effect.map(Hosts.proof({ ...signing, purpose, bind }), Redacted.value);
  const knowing = (key: Hosts.HostKey | undefined) => ({ origin, key: (id: string) => Effect.succeed(id === host ? key : undefined) });

  it("names the host whose enrolled key signed it", () =>
    run(Effect.gen(function* () {
      const { publicKey, signing } = yield* enrolled;
      const signed = yield* bearer(signing);
      const got1 = yield* Identity.hostToken(signed, knowing(publicKey));
      expect(got1).toBe(host);
    })));

  it("refuses another key's token, a host with no key or a revoked one, and a host that signs as another", () =>
    run(Effect.gen(function* () {
      const real = yield* enrolled;
      const forger = yield* enrolled;
      const forged = yield* bearer(forger.signing);
      const got2 = yield* reason(Identity.hostToken(forged, knowing(real.publicKey)));
      expect(got2).toBe("the token's signature does not check out");
      // No key (never enrolled, or revoked): every token of it stops at once.
      const signed = yield* bearer(real.signing);
      const got3 = yield* reason(Identity.hostToken(signed, knowing(undefined)));
      expect(got3).toBe(`${host} has no enrolled key`);
      // Naming another host reads that host's key, which is not the signer's: a host cannot sign as another.
      const as = yield* bearer({ ...real.signing, host: "other" });
      const got4 = yield* reason(Identity.hostToken(as, knowing(real.publicKey)));
      expect(got4).toBe("other has no enrolled key");
      const other = yield* enrolled;
      const crossed = yield* bearer({ ...other.signing, host: "other" });
      const got5 = yield* reason(Identity.hostToken(crossed, { origin, key: (id) => Effect.succeed(id === "other" ? real.publicKey : undefined) }));
      expect(got5).toBe("the token's signature does not check out");
      const got6 = yield* reason(Identity.hostToken("not-a-token", knowing(real.publicKey)));
      expect(got6).toContain("not a signed JWT");
    })));

  it("refuses a token for another API, an expired one and one that lives too long", () =>
    run(Effect.gen(function* () {
      const { publicKey, secret, signing } = yield* enrolled;
      const elsewhere = yield* bearer({ ...signing, origin: "https://other.example" });
      const got7 = yield* reason(Identity.hostToken(elsewhere, knowing(publicKey)));
      expect(got7).toBe("the token's aud claim does not match the rules");
      const key = yield* Jwk.importPrivate(secret, "EdDSA");
      const claims = Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, iat: Schema.Finite, exp: Schema.Finite });
      const at = now();
      const expired = yield* signedBy(key, claims, { iss: host, sub: host, aud: origin, iat: at - 600, exp: at - 120 });
      const got8 = yield* reason(Identity.hostToken(expired, knowing(publicKey)));
      expect(got8).toBe("the token's exp claim has expired");
      // A token good for a day is one that could be stolen for a day.
      const long = yield* signedBy(key, claims, { iss: host, sub: host, aud: origin, iat: at, exp: at + 24 * 3600 });
      const got9 = yield* reason(Identity.hostToken(long, knowing(publicKey)));
      expect(got9).toContain("lives longer than 10 minutes");
      // And one with no issued-at time cannot be told from one that lives for ever.
      const noIat = yield* signedBy(key, Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, exp: Schema.Finite }), { iss: host, sub: host, aud: origin, exp: at + 60 });
      const got10 = yield* reason(Identity.hostToken(noIat, knowing(publicKey)));
      expect(got10).toContain("iat");
    })));

  it("proves that the key's holder asks for a purpose, bound to a code or key, and nothing else", () =>
    run(Effect.gen(function* () {
      const { publicKey, signing } = yield* enrolled;
      const options = { host, key: publicKey, origin, purpose: "enroll", bind: "digest" };
      const proved = yield* proving(signing, "enroll", "digest");
      yield* Identity.hostProof(proved, options);
      const got11 = yield* reason(Identity.hostProof(proved, { ...options, bind: "another" }));
      expect(got11).toBe("the proof is for something else");
      const got12 = yield* reason(Identity.hostProof(proved, { ...options, purpose: "rotate" }));
      expect(got12).toBe("the proof is for something else");
      // Another key's proof does not show this key.
      const other = yield* enrolled;
      const got13 = yield* reason(Identity.hostProof(proved, { ...options, key: other.publicKey }));
      expect(got13).toBe("the token's signature does not check out");
      // A plain token carries no purpose: it is no proof.
      const plain = yield* bearer(signing);
      const got14 = yield* reason(Identity.hostProof(plain, options));
      expect(got14).toBeDefined();
    })));
});
