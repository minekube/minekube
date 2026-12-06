import { isNetworkIssuer, issuerOf, type MemberKey, type OpenIdConfiguration, type TrustRule } from "@minekube/network/Registry";
import { Array, Effect, Layer, Option, Schema, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { dual } from "effect/Function";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { JoseError, Jwks, Jwt } from "effect/jose";

// Every network is an OpenID Connect issuer (docs/network.md, "Jedes Netzwerk ist ein OIDC-Issuer"): its key set
// holds the keys of its instances, which sign their own tokens. And a network trusts tokens of other issuers
// to let a server's key in (federated joins).

/** The discovery document of a network's issuer: tokens only, no sign-in, like a Kubernetes cluster's issuer. */
export const discovery = (issuer: string): OpenIdConfiguration => ({
  issuer,
  jwks_uri: `${issuer}/jwks`,
  response_types_supported: ["id_token"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["EdDSA"],
});

const bytes = (hex: string) => Uint8Array.from(Option.getOrElse(String.match(hex, /../g), () => []), (pair) => Number.parseInt(pair, 16));

/** An instance's key in its network's key set: the id is the Ed25519 public key, and also the `kid`. */
export const memberKey = (id: string): MemberKey => ({ kty: "OKP", crv: "Ed25519", x: Base64Url.encode(bytes(id)), kid: id, alg: "EdDSA", use: "sig" });

/** Whether `rule` covers a token's subject. */
export const covers: {
  (subject: string): (rule: TrustRule) => boolean;
  (rule: TrustRule, subject: string): boolean;
} = dual(2, (rule: TrustRule, subject: string) =>
  rule.match === "exact" ? subject === rule.subject : String.startsWith(subject, rule.subject));

/** Why a token does not let a key in. The reason goes back to the instance, so it names no secret. */
export class Untrusted extends Schema.TaggedError<Untrusted, { readonly brand: unique symbol }>()("Untrusted", { reason: Schema.String }) {}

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

/** Hosts plain HTTP stays on the machine for: a registry there, in development. */
const loopback = ["localhost", "127.0.0.1", "[::1]"];

/** Whether the registry may read `issuer`'s keys over the network: HTTPS, or plain HTTP on this machine. */
const reachable = (issuer: string) => {
  const url = URL.parse(issuer);
  return url !== null && (url.protocol === "https:" || (url.protocol === "http:" && loopback.includes(url.hostname)));
};

/**
 * Whether `issuer` reads as a Minekube network's, on any host and in any spelling: its path, decoded, lowercased and
 * with repeated and trailing slashes dropped, ends in `/n/<name>`. A third party's issuer with such a path is taken
 * for one too; it uses another path.
 */
const namesNetwork = (issuer: string) => {
  const url = URL.parse(issuer);
  if (url === null) return false;
  // A malformed escape stays as written.
  const decoded = Option.getOrElse(Option.liftThrowable(decodeURIComponent)(url.pathname), () => url.pathname);
  const path = String.replace(String.replace(String.toLowerCase(decoded), /\/{2,}/gu, "/"), /\/$/u, "");
  return /\/n\/[^/]+$/u.test(path);
};

/**
 * Whether a token `rule` covers is only the server whose key signed it (`sub` is `kid`, the joining key): a rule
 * written as a network's, or any whose issuer reads as one (`namesNetwork`), such as one stored before the registry
 * refused plain rules for those.
 */
export const bindsSigner = (rule: TrustRule) => rule.kind === "network" || namesNetwork(rule.issuer);

/**
 * Why the registry does not keep `rule`, or `undefined` when it does. A network's rule names the issuer exactly as
 * its registry writes it, since that rule alone binds a token to the key that signed it, and takes its keys from there:
 * a key set given with it would keep trusting servers that network let go. Any other rule must not read as a
 * network's (`namesNetwork`): it would take any member's token for any subject.
 */
export const invalidRule = (rule: TrustRule) => {
  if (rule.kind !== "network") {
    return namesNetwork(rule.issuer)
      ? `${rule.issuer} reads as a Minekube network's issuer: trust it with --network-issuer, so its tokens let in only the server that signed them`
      : undefined;
  }
  if (rule.jwks !== undefined) return "a network's keys come from its registry: leave out the key set";
  const url = URL.parse(rule.issuer);
  const name = url === null ? undefined : String.slice(url.pathname, "/n/".length);
  if (url === null || name === undefined || !isNetworkIssuer(rule.issuer) || issuerOf(url.origin, name) !== rule.issuer || !reachable(rule.issuer)) {
    return `write a network's issuer as its registry writes it, https://<registry>/n/<network>; not ${rule.issuer}`;
  }
  return undefined;
};

/** The issuer's key set through its discovery document. The issuer comes from a trust rule, never from the token alone. */
const remoteKeys = (issuer: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (!reachable(issuer)) return yield* Untrusted.make({ reason: `the issuer ${issuer} is not HTTPS; give the rule its key set` });
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const found = yield* client.get(`${String.replace(issuer, /\/$/, "")}/.well-known/openid-configuration`).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ForeignConfiguration)),
        Effect.mapError(() => Untrusted.make({ reason: `the issuer ${issuer} has no readable OpenID configuration` })),
      );
      if (found.issuer !== issuer) return yield* Untrusted.make({ reason: `the issuer ${issuer} names itself ${found.issuer}` });
      if (!reachable(found.jwks_uri)) return yield* Untrusted.make({ reason: `the issuer ${issuer} keeps its keys at ${found.jwks_uri}, which is not HTTPS` });
      // Read now, for this one token: a key the issuer dropped, such as a server a network let go, counts no longer.
      const keys = yield* client.get(found.jwks_uri).pipe(
        Effect.flatMap((response) => response.json),
        Effect.mapError(() => Untrusted.make({ reason: "the issuer's key set could not be read" })),
      );
      return yield* localKeys(keys);
    }),
  ).pipe(
    // Neither the discovery document nor the key set may send the registry elsewhere.
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );

/** A key set the registry has: a rule's, or one it just read. */
const localKeys = (jwks: unknown) =>
  Schema.decodeUnknownEffect(Jwks.KeySet)(jwks).pipe(
    Effect.mapBoth({
      onSuccess: Jwks.layerLocal,
      onFailure: () => Untrusted.make({ reason: "the key set is not a valid public key set" }),
    }),
  );

/**
 * The rule of `rules` that trusts `token`, after checking its signature against the issuer's keys and its
 * time, issuer, audience and subject. Fails with the reason otherwise.
 */
export const trusted = Effect.fn("Identity.trusted")(function* (token: string, rules: ReadonlyArray<TrustRule>) {
  const unverified = yield* Jwt.decodeUnverified(token).pipe(Effect.mapError(() => Untrusted.make({ reason: "the token is not a signed JWT" })));
  const issuer = unverified.claims.iss;
  const candidates = Array.filter(rules, (rule) => rule.issuer === issuer);
  if (typeof issuer !== "string" || candidates.length === 0) return yield* Untrusted.make({ reason: "no rule trusts tokens of this issuer" });
  const jwks = Option.getOrUndefined(Option.flatMapNullishOr(Array.findFirst(candidates, (rule) => rule.jwks !== undefined), (rule) => rule.jwks));
  const verified = yield* Jwt.verifyWithKeySet(Schema.Struct({}), token, {
    issuer,
    audience: Array.map(candidates, (rule) => rule.audience),
    algorithms,
    clockTolerance: "30 seconds",
    requiredClaims: ["exp", "sub", "aud"],
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the key set is the matching rule's, chosen per token, and verifies this one token.
    Effect.provide((jwks === undefined ? remoteKeys(issuer) : Layer.unwrap(localKeys(jwks))).pipe(
      Layer.provideMerge(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    )),
    Effect.mapError((error) => (Schema.is(Untrusted)(error) ? error : Untrusted.make({ reason: why(error) }))),
  );
  const { sub, aud } = verified.registeredClaims;
  const audiences = typeof aud === "string" ? [aud] : (aud ?? []);
  const uncovered = Untrusted.make({ reason: "no rule covers the token's subject" });
  if (sub === undefined) return yield* uncovered;
  // A network's key set has a key per member: any of them verifies, so only the `kid` says whose key signed, and a
  // member that names another as `sub` would pass for it. A rule binds the signer when it is written as a network's or
  // its issuer names one (`bindsSigner`), however the rule was written.
  if (Array.some(candidates, bindsSigner) && verified.protectedHeader.kid !== sub) {
    return yield* Untrusted.make({ reason: "the token's subject is not the key that signed it" });
  }
  const rule = Array.findFirst(candidates, (rule) => audiences.includes(rule.audience) && covers(rule, sub));
  if (Option.isNone(rule)) return yield* uncovered;
  return { rule: rule.value, subject: sub };
});
