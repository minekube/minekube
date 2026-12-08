import { defaultAudience, OidcRule as OidcRuleSchema, type OidcRule } from "@minekube/network/Access";
import { type HostKey, tokenLifetime } from "@minekube/network/Hosts";
import { HostId, isNetworkIssuer, issuerOf, type MemberKey, type OpenIdConfiguration, type Operator } from "@minekube/network/Registry";
import { Array, Clock, Effect, Layer, Option, Schema, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { dual } from "effect/Function";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { JoseError, Jwks, Jwt } from "effect/jose";

// Every network is an OpenID Connect issuer (docs/network.md, "Jedes Netzwerk ist ein OIDC-Issuer"): its key set
// holds the keys of its instances, which sign their own tokens. An OIDC rule (`Access.ts`) names the tokens of another
// issuer a role is given to; what a token proves is evaluated here, and which role it holds is the engine's to say.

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

/**
 * A rule for a token: the issuer's tokens for an audience whose `sub` is `subject` (or starts with it, for `match:
 * "prefix"`). An operator is one (`MINEKUBE_OPERATORS`); an OIDC rule becomes one (`tokenRule`), with its id.
 */
export interface TokenRule {
  readonly issuer: string;
  readonly audience: string;
  readonly subject: string;
  readonly match: "exact" | "prefix";
  readonly jwks?: Operator["jwks"];
}

/** An OIDC rule of a network or of the API as a token rule, which carries its id and the labels it gives. */
export const tokenRule = ({ id, rule }: { readonly id: string; readonly rule: OidcRule }): TokenRule & { readonly id: string; readonly labels?: Readonly<Record<string, string>> } => ({
  id,
  issuer: rule.issuer,
  audience: rule.audience ?? defaultAudience,
  ...("subject" in rule ? { subject: rule.subject, match: "exact" as const } : { subject: rule.subjectPrefix, match: "prefix" as const }),
  ...(rule.jwks === undefined ? {} : { jwks: rule.jwks }),
  ...(rule.labels === undefined ? {} : { labels: rule.labels }),
});

/** Whether two OIDC rules are the same, field by field. */
const sameRule = Schema.toEquivalence(OidcRuleSchema);

/**
 * Whether two OIDC rules take the same tokens (issuer, audience, subject or prefix, keys), so a rule replaced by the
 * second one lets in no one the first did not: its labels may differ.
 */
export const sameTokens: {
  (right: OidcRule): (left: OidcRule) => boolean;
  (left: OidcRule, right: OidcRule): boolean;
} = dual(2, (left: OidcRule, right: OidcRule) => {
  const { labels: _left, ...tokensOfLeft } = left;
  const { labels: _right, ...tokensOfRight } = right;
  return sameRule({ ...tokensOfLeft, audience: left.audience ?? defaultAudience }, { ...tokensOfRight, audience: right.audience ?? defaultAudience });
});

/**
 * Whether a subject prefix ends where a part of a subject does (`:` or `/`), so `repo:acme/` never covers
 * `repo:acme-evil/...`. A rule with another prefix covers nothing.
 */
export const delimitedPrefix = (prefix: string) => String.endsWith(prefix, ":") || String.endsWith(prefix, "/");

/** Whether `rule` trusts tokens whose subject is `subject`. */
export const covers: {
  (subject: string): (rule: TokenRule) => boolean;
  (rule: TokenRule, subject: string): boolean;
} = dual(2, (rule: TokenRule, subject: string): boolean =>
  rule.match === "exact" ? subject === rule.subject : delimitedPrefix(rule.subject) && String.startsWith(subject, rule.subject));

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

// What the API needs of a foreign issuer's discovery document.
const ForeignConfiguration = Schema.Struct({ issuer: Schema.String, jwks_uri: Schema.String });

/** Hosts plain HTTP stays on the machine for: an API there, in development. */
const loopback = ["localhost", "127.0.0.1", "[::1]"];

/** Whether the API may read `issuer`'s keys over the network: HTTPS, or plain HTTP on this machine. */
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
 * Why the API does not keep the OIDC rule `rule`, or `undefined` when it does: a subject prefix must end with a delimiter
 * (`delimitedPrefix`). An issuer that reads as a Minekube
 * network's (`namesNetwork`) is refused: its tokens are any member's, so a role for a network's servers is given with
 * `servers:<network>`, which lets in only the server whose key signed the token (`memberToken`).
 */
export const invalidRule = (rule: OidcRule) =>
  namesNetwork(rule.issuer)
    ? `${rule.issuer} reads as a Minekube network's issuer: give the role to servers:<network> instead, so only the server that signed its token counts`
    : "subjectPrefix" in rule && !delimitedPrefix(rule.subjectPrefix)
    ? `The subject prefix ${rule.subjectPrefix} must end with : or /, so it never covers a subject that only starts like it (repo:acme-evil for repo:acme)`
    : undefined;

/** How long an issuer's key set read through its discovery is used before it is read again. */
const keysFor = 5 * 60_000;

/**
 * How long a key set is kept at least, even when a token it does not verify asks to read it again (a rotated key): so
 * tokens that do not check out make the API ask an issuer once in this time at most, however many come.
 */
const keysAtLeast = 30_000;

/** The most issuers whose key sets one isolate keeps: past it the oldest goes. */
const keptIssuers = 64;

/**
 * Each issuer's key set as read last, per isolate, for `keysFor`: the tokens of an issuer some rule names never make
 * the API ask the issuer each time. A token its kept set does not verify drops it (`trusted`), so a rotated key counts
 * from the next token on.
 */
const keySets = new Map<string, { readonly keys: unknown; readonly read: number; readonly until: number }>();

/** The issuer's key set through its discovery document, or as kept. The issuer comes from an OIDC rule, never from the token alone. */
const remoteKeys = (issuer: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const kept = keySets.get(issuer);
      if (kept !== undefined && kept.until > now) return yield* localKeys(kept.keys);
      if (!reachable(issuer)) return yield* Untrusted.make({ reason: `the issuer ${issuer} is not HTTPS; give the rule its key set` });
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const found = yield* client.get(`${String.replace(issuer, /\/$/, "")}/.well-known/openid-configuration`).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ForeignConfiguration)),
        Effect.mapError(() => Untrusted.make({ reason: `the issuer ${issuer} has no readable OpenID configuration` })),
      );
      if (found.issuer !== issuer) return yield* Untrusted.make({ reason: `the issuer ${issuer} names itself ${found.issuer}` });
      if (!reachable(found.jwks_uri)) return yield* Untrusted.make({ reason: `the issuer ${issuer} keeps its keys at ${found.jwks_uri}, which is not HTTPS` });
      const keys = yield* client.get(found.jwks_uri).pipe(
        Effect.flatMap((response) => response.json),
        Effect.mapError(() => Untrusted.make({ reason: "the issuer's key set could not be read" })),
      );
      const layer = yield* localKeys(keys);
      keySets.delete(issuer);
      keySets.set(issuer, { keys, read: now, until: now + keysFor });
      for (const oldest of keySets.keys()) {
        if (keySets.size <= keptIssuers) break;
        keySets.delete(oldest);
      }
      return layer;
    }),
  ).pipe(
    // Neither the discovery document nor the key set may send the API elsewhere.
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );

/** A key set the API has: a rule's, or one it just read. */
const localKeys = (jwks: unknown) =>
  Schema.decodeUnknownEffect(Jwks.KeySet)(jwks).pipe(
    Effect.mapBoth({
      onSuccess: Jwks.layerLocal,
      onFailure: () => Untrusted.make({ reason: "the key set is not a valid public key set" }),
    }),
  );

/** Whether a token `rule` covers is only the server whose key signed it: its issuer reads as a network's (`namesNetwork`). */
const bindsSigner = (rule: TokenRule) => namesNetwork(rule.issuer);

/**
 * The rules of `rules` that trust `token`, after checking its signature against the issuer's keys and its time, issuer,
 * audience and subject: `rule` the first of them, `rules` all, and the token's subject. Fails with the reason otherwise.
 */
export const trusted = Effect.fn("Identity.trusted")(function* <R extends TokenRule>(token: string, rules: ReadonlyArray<R>) {
  const unverified = yield* Jwt.decodeUnverified(token).pipe(Effect.mapError(() => Untrusted.make({ reason: "the token is not a signed JWT" })));
  const issuer = unverified.claims.iss;
  const candidates = Array.filter(rules, (rule) => rule.issuer === issuer);
  if (typeof issuer !== "string" || candidates.length === 0) return yield* Untrusted.make({ reason: "no rule trusts tokens of this issuer" });
  const jwks = Option.getOrUndefined(Option.flatMapNullishOr(Array.findFirst(candidates, (rule) => rule.jwks !== undefined), (rule) => rule.jwks));
  const verified = yield* Jwt.verifyWithKeySet(Schema.Struct({}), token, {
    issuer,
    audience: Array.dedupe(Array.map(candidates, (rule) => rule.audience)),
    algorithms,
    clockTolerance: "30 seconds",
    requiredClaims: ["exp", "sub", "aud"],
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the key set is the matching rule's, chosen per token, and verifies this one token.
    Effect.provide((jwks === undefined ? remoteKeys(issuer) : Layer.unwrap(localKeys(jwks))).pipe(
      Layer.provideMerge(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    )),
    Effect.mapError((error) => (Schema.is(Untrusted)(error) ? error : Untrusted.make({ reason: why(error) }))),
    // A kept key set that did not verify it may be one the issuer rotated since: a token after `keysAtLeast` reads it again.
    Effect.tapError(() =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const kept = keySets.get(issuer);
        if (kept !== undefined && now - kept.read >= keysAtLeast) keySets.delete(issuer);
      })),
  );
  const { sub, aud } = verified.registeredClaims;
  const audiences = typeof aud === "string" ? [aud] : (aud ?? []);
  const uncovered = Untrusted.make({ reason: "no rule covers the token's subject" });
  if (sub === undefined) return yield* uncovered;
  // A network's key set has a key per member: any of them verifies, so only the `kid` says whose key signed, and a
  // member that names another as `sub` would pass for it.
  if (Array.some(candidates, bindsSigner) && verified.protectedHeader.kid !== sub) {
    return yield* Untrusted.make({ reason: "the token's subject is not the key that signed it" });
  }
  const covering = Array.filter(candidates, (rule) => audiences.includes(rule.audience) && covers(rule, sub));
  const [rule] = covering;
  if (rule === undefined) return yield* uncovered;
  return { rule, rules: covering, subject: sub };
});

/** What `memberToken` says of a token that is no network's of this API: the caller goes on with other ways to read it. */
export const notNetworkToken = "the token is not one of a network on this API";

/**
 * The network and member whose key signed `token`: a token of a network that lives on this API (`origin`) for
 * `audience`, checked against the keys its members have now (`members` of that network), so a server the network let go
 * stops counting. Its `sub` is the `kid`, the instance id. Fails with the reason otherwise.
 */
export const memberToken = Effect.fn("Identity.memberToken")(function* <R>(
  token: string,
  options: {
    readonly origin: string;
    readonly audience: string;
    /** The ids of a network's members now. */
    readonly members: (network: string) => Effect.Effect<ReadonlyArray<string>, never, R>;
  },
) {
  const unverified = yield* Jwt.decodeUnverified(token).pipe(Effect.mapError(() => Untrusted.make({ reason: "the token is not a signed JWT" })));
  const issuer = unverified.claims.iss;
  const name = typeof issuer === "string" && isNetworkIssuer(issuer) ? String.slice(new URL(issuer).pathname, "/n/".length) : undefined;
  if (typeof issuer !== "string" || name === undefined || issuerOf(options.origin, name) !== issuer) {
    return yield* Untrusted.make({ reason: notNetworkToken });
  }
  const ids = yield* options.members(name);
  const verified = yield* Jwt.verifyWithKeySet(Schema.Struct({}), token, {
    issuer,
    audience: options.audience,
    algorithms: ["EdDSA"],
    clockTolerance: "30 seconds",
    requiredClaims: ["exp", "iat", "sub", "aud"],
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the key set is the network's members' keys now, and verifies this one token.
    Effect.provide(Layer.unwrap(localKeys({ keys: Array.map(ids, memberKey) })).pipe(
      Layer.provideMerge(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    )),
    Effect.mapError((error) => (Schema.is(Untrusted)(error) ? error : Untrusted.make({ reason: why(error) }))),
  );
  const { sub, exp, iat } = verified.registeredClaims;
  if (sub === undefined || verified.protectedHeader.kid !== sub) {
    return yield* Untrusted.make({ reason: "the token's subject is not the key that signed it" });
  }
  // A member signs its tokens for minutes (the connector for 5): one good for longer is no member's, and a stolen one ends soon.
  if (exp === undefined || iat === undefined || exp - iat > tokenLifetime) {
    return yield* Untrusted.make({ reason: `the token lives longer than ${tokenLifetime / 60} minutes: a member signs a new one` });
  }
  return { network: name, id: sub };
});

/** A host's public key as a key set takes it: the id is its `kid`. */
const hostKeyOf = (id: string, key: HostKey) => ({ kty: key.kty, crv: key.crv, x: key.x, kid: id, alg: "EdDSA", use: "sig" });

/** The host a token names (`iss`), before it is verified: whose key to read. Fails when the token names none. */
export const hostNamed = Effect.fn("Identity.hostNamed")(function* (token: string) {
  const unverified = yield* Jwt.decodeUnverified(token).pipe(Effect.mapError(() => Untrusted.make({ reason: "the token is not a signed JWT" })));
  const issuer = unverified.claims.iss;
  if (typeof issuer !== "string" || !Schema.is(HostId)(issuer)) return yield* Untrusted.make({ reason: "the token names no host" });
  return issuer;
});

/**
 * Checks `token` against `key`, the one public key of host `id`: EdDSA, `kid`, `iss` and `sub` the host, `aud` the API's
 * `origin`, and a lifetime of at most `tokenLifetime` seconds from `iat` (both required), so a stolen token is good for
 * minutes, never for good.
 */
const checkedHost = Effect.fn("Identity.checkedHost")(function* <A, I>(
  id: string,
  token: string,
  key: HostKey,
  options: { readonly origin: string; readonly claims: Schema.Codec<A, I> },
) {
  const verified = yield* Jwt.verifyWithKeySet(options.claims, token, {
    issuer: id,
    audience: options.origin,
    algorithms: ["EdDSA"],
    clockTolerance: "30 seconds",
    requiredClaims: ["exp", "iat", "sub", "aud", "iss"],
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the key set is the host's one key now, and verifies this one token.
    Effect.provide(Layer.unwrap(localKeys({ keys: [hostKeyOf(id, key)] })).pipe(
      Layer.provideMerge(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    )),
    Effect.mapError((error) => (Schema.is(Untrusted)(error) ? error : Untrusted.make({ reason: why(error) }))),
  );
  const { sub, exp, iat } = verified.registeredClaims;
  if (sub !== id || verified.protectedHeader.kid !== id) return yield* Untrusted.make({ reason: "the token's subject is not the host whose key signed it" });
  if (exp === undefined || iat === undefined || exp - iat > tokenLifetime) {
    return yield* Untrusted.make({ reason: `the token lives longer than ${tokenLifetime / 60} minutes: a host signs a new one for each request` });
  }
  return verified.claims;
});

/**
 * The host whose key signed `token`, a request's credential: its `iss` names the host, `key` reads that host's public
 * key now (none for a host without one, or revoked: so its tokens stop at once), and the token must check out against
 * it (`checkedHost`). Fails with the reason otherwise.
 */
export const hostToken = Effect.fn("Identity.hostToken")(function* <R>(
  token: string,
  options: { readonly origin: string; readonly key: (host: string) => Effect.Effect<HostKey | undefined, never, R> },
) {
  const id = yield* hostNamed(token);
  const key = yield* options.key(id);
  if (key === undefined) return yield* Untrusted.make({ reason: `${id} has no enrolled key` });
  yield* checkedHost(id, token, key, { origin: options.origin, claims: Schema.Struct({}) });
  return id;
});

/** What a host's proof says besides who and when: why it was signed, and what it binds to. */
const Proof = Schema.Struct({ purpose: Schema.String, bind: Schema.String });

/**
 * A proof that whoever shows `key` holds its private key, as a token it signed (`checkedHost`) for `purpose` (`enroll`,
 * `rotate`), bound to `bind` (the code's digest, the new key's `x`): so a code or a key cannot be paired with another
 * host's key or replayed for another purpose. Fails with the reason otherwise.
 */
export const hostProof = Effect.fn("Identity.hostProof")(function* (
  token: string,
  options: { readonly host: string; readonly key: HostKey; readonly origin: string; readonly purpose: string; readonly bind: string },
) {
  const proof = yield* checkedHost(options.host, token, options.key, { origin: options.origin, claims: Proof });
  if (proof.purpose !== options.purpose || proof.bind !== options.bind) return yield* Untrusted.make({ reason: "the proof is for something else" });
});
