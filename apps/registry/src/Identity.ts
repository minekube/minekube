import type { MemberKey, OpenIdConfiguration, TrustRule } from "@minekube/network/Registry";
import { Data, Effect, Layer, Schema } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { JoseError, Jwks, Jwt } from "effect/jose";

// Every network is an OpenID Connect issuer (docs/network.md, "Jedes Netzwerk ist ein OIDC-Issuer"): its key set
// holds the keys of its instances, which sign their own tokens. And a network trusts tokens of other issuers
// to let a server's key in (federated joins).

/** A network's issuer: under the registry, so one HTTPS origin serves every network. */
export const issuerOf = (origin: string, network: string) => `${origin}/n/${network}`;

/** The discovery document of a network's issuer: tokens only, no sign-in, like a Kubernetes cluster's issuer. */
export const discovery = (issuer: string): OpenIdConfiguration => ({
  issuer,
  jwks_uri: `${issuer}/jwks`,
  response_types_supported: ["id_token"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["EdDSA"],
});

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

/** An instance's key in its network's key set: the id is the Ed25519 public key, and also the `kid`. */
export const memberKey = (id: string): MemberKey => ({ kty: "OKP", crv: "Ed25519", x: Base64Url.encode(bytes(id)), kid: id, alg: "EdDSA", use: "sig" });

/** Whether `rule` covers a token's subject. */
export const covers = (rule: TrustRule, subject: string) =>
  rule.match === "exact" ? subject === rule.subject : subject.startsWith(rule.subject);

/** Why a token does not let a key in. The reason goes back to the instance, so it names no secret. */
export class Untrusted extends Data.TaggedError("Untrusted")<{ readonly reason: string }> {}

/** Foreign tokens are signed asymmetrically; a shared secret would let anyone who checks tokens make them. */
const algorithms = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"] as const;

const claimWords = {
  invalid: "is invalid",
  missing: "is missing",
  mismatch: "does not match the rules",
  expired: "has expired",
  notYetValid: "is not valid yet",
  tooOld: "is too old",
  future: "lies in the future",
} as const;

/** What went wrong with a foreign token, in words for the server that showed it. */
const why = (error: JoseError.JoseError | Schema.SchemaError) => {
  if (!JoseError.isJoseError(error)) return "the token's claims are malformed";
  const reason = error.reason;
  switch (reason._tag) {
    case "KeySetUnavailable":
      return "the issuer's key set could not be read";
    case "KeyNotFound":
    case "AmbiguousKey":
      return "no key of the issuer matches the token";
    case "AlgorithmNotAllowed":
      return "the token's algorithm is not allowed";
    case "ClaimValidationFailed":
      return `the token's ${reason.claim} claim ${claimWords[reason.reason]}`;
    default:
      return "the token's signature does not check out";
  }
};

// What the registry needs of a foreign issuer's discovery document.
const ForeignConfiguration = Schema.Struct({ issuer: Schema.String, jwks_uri: Schema.String });

/** The issuer's key set through its discovery document. The issuer comes from a trust rule, never from the token alone. */
const remoteKeys = (issuer: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (!issuer.startsWith("https://")) return yield* new Untrusted({ reason: `the issuer ${issuer} is not HTTPS; give the rule its key set` });
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const found = yield* client.get(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ForeignConfiguration)),
        Effect.mapError(() => new Untrusted({ reason: `the issuer ${issuer} has no readable OpenID configuration` })),
      );
      if (found.issuer !== issuer) return yield* new Untrusted({ reason: `the issuer ${issuer} names itself ${found.issuer}` });
      return Jwks.layerRemote({ url: found.jwks_uri });
    }),
  ).pipe(
    // Neither the discovery document nor the key set may send the registry elsewhere.
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );

const localKeys = (jwks: NonNullable<TrustRule["jwks"]>) =>
  Layer.unwrap(
    Schema.decodeUnknownEffect(Jwks.KeySet)(jwks).pipe(
      Effect.map(Jwks.layerLocal),
      Effect.mapError(() => new Untrusted({ reason: "the rule's key set is not a valid public key set" })),
    ),
  );

/**
 * The rule of `rules` that trusts `token`, after checking its signature against the issuer's keys and its
 * time, issuer, audience and subject. Fails with the reason otherwise.
 */
export const trusted = Effect.fn("Identity.trusted")(function* (token: string, rules: ReadonlyArray<TrustRule>) {
  const unverified = yield* Jwt.decodeUnverified(token).pipe(Effect.mapError(() => new Untrusted({ reason: "the token is not a signed JWT" })));
  const issuer = unverified.claims.iss;
  const candidates = rules.filter((rule) => rule.issuer === issuer);
  if (typeof issuer !== "string" || candidates.length === 0) return yield* new Untrusted({ reason: "no rule trusts tokens of this issuer" });
  const jwks = candidates.find((rule) => rule.jwks !== undefined)?.jwks;
  const verified = yield* Jwt.verifyWithKeySet(Schema.Struct({}), token, {
    issuer,
    audience: candidates.map((rule) => rule.audience),
    algorithms,
    clockTolerance: "30 seconds",
    requiredClaims: ["exp", "sub", "aud"],
  }).pipe(
    Effect.provide((jwks === undefined ? remoteKeys(issuer) : localKeys(jwks)).pipe(
      Layer.provideMerge(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    )),
    Effect.mapError((error) => (error instanceof Untrusted ? error : new Untrusted({ reason: why(error) }))),
  );
  const { sub, aud } = verified.registeredClaims;
  const audiences = typeof aud === "string" ? [aud] : (aud ?? []);
  const uncovered = new Untrusted({ reason: "no rule covers the token's subject" });
  if (sub === undefined) return yield* uncovered;
  const rule = candidates.find((rule) => audiences.includes(rule.audience) && covers(rule, sub));
  if (rule === undefined) return yield* uncovered;
  return { rule, subject: sub };
});
