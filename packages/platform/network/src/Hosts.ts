/**
 * Hosts that run managed instances belong to accounts (`docs/cloud-games.md`, "Hosts gehören Konten"): an account makes
 * one (`PUT /v1/hosts/:host`), asks for a short-lived single-use enrollment code (`mkh_…`), and the host software makes
 * its own Ed25519 key, shows the code once with the public key and proof that it holds the private one, and from then on
 * signs short-lived tokens with it. The API keeps only the public key; the host rotates it, its owner revokes it. No
 * static token ever stands for a host.
 *
 * A token is a JWT signed with the host's key (`alg` EdDSA, `kid` the host's id): `iss` and `sub` the host's id, `aud` the
 * API's origin, valid for `tokenLifetime` at most. Refusals are JSON with their tag, as for `InstancesApi`.
 */
import { Clock, Effect, Redacted, Schema } from "effect";
import { Jwk, Jwt } from "effect/jose";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { BadRequest, Forbidden, NotFound, TooManyRequests, Unauthorized } from "./Errors.ts";
import { Conflict } from "./Instances.ts";
import { HostId } from "./Registry.ts";

/** An enrollment code starts with this, so a secret scanner knows it. Like the other tokens (`mka_`, `mke_`, `mki_`). */
export const enrollmentPrefix = "mkh_";

/** How long an enrollment code works, in milliseconds. */
export const enrollmentLifetime = 15 * 60_000;

/** How long a host's token may be valid at most, in seconds: the API refuses a token whose `exp` is further past `iat`. */
export const tokenLifetime = 10 * 60;

/** How long a token a host signs for one request is valid, in seconds: far less than `tokenLifetime`, which is the most the API takes. */
export const signedFor = 120;

/** The most hosts one account owns. */
export const maxHostsPerAccount = 16;

/** A host's public key: Ed25519, as a JWK, with nothing besides (the API keeps these three members only). */
export const HostKey = Schema.Struct({
  kty: Schema.Literal("OKP"),
  crv: Schema.Literal("Ed25519"),
  x: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)),
}).annotate({ identifier: "HostKey" });
export type HostKey = typeof HostKey.Type;

/** A host as its owner sees it: who owns it, and whether it has a key. */
export const HostRecord = Schema.Struct({
  host: HostId,
  /** `account:<uuid>`; none for a host an operator of the deployment made, which the API's admins manage. */
  owner: Schema.optionalKey(Schema.String),
  /** Unix ms. */
  createdAt: Schema.Int,
  /** The public key it enrolled, and when; none until it enrolls, or once its key is revoked. */
  key: Schema.optionalKey(Schema.Struct({ publicKey: HostKey, enrolledAt: Schema.Int })),
  /** Unix ms until which an enrollment code is good, if one is pending. */
  enrollmentExpiresAt: Schema.optionalKey(Schema.Int),
}).annotate({ identifier: "HostRecord" });
export type HostRecord = typeof HostRecord.Type;

/**
 * Makes a host, or answers it again. An admin of the API may name another account as its owner, and may make a host
 * without one (an operator of the deployment does): `owner` is `account:<uuid>`.
 */
export const HostRequest = Schema.Struct({ owner: Schema.optionalKey(Schema.String) }).annotate({ identifier: "HostRequest" });
export type HostRequest = typeof HostRequest.Type;

/** A new enrollment code, shown once: it replaces any earlier one and works once, until `expiresAt`. */
export const EnrollmentCode = Schema.Struct({ code: Schema.String, expiresAt: Schema.Int }).annotate({ identifier: "EnrollmentCode" });
export type EnrollmentCode = typeof EnrollmentCode.Type;

/**
 * A host shows its enrollment code with its new public key and a proof it holds the private key: a token signed by that
 * key (`sub` the host's id, `aud` the API's origin, `enroll` the code's SHA-256 in hex).
 */
export const EnrollRequest = Schema.Struct({ code: Schema.String, publicKey: HostKey, proof: Schema.String }).annotate({ identifier: "EnrollRequest" });
export type EnrollRequest = typeof EnrollRequest.Type;

/** A host rotates its key: the new public key, and a proof signed by it (`rotate`, the new key's `x`); the old key signs the request. */
export const RotateRequest = Schema.Struct({ publicKey: HostKey, proof: Schema.String }).annotate({ identifier: "RotateRequest" });
export type RotateRequest = typeof RotateRequest.Type;

/**
 * What a host keeps secret: its Ed25519 private key as a JWK. It is made once on the host (`generateKey`), never leaves it,
 * and only its public half (`HostKey`) goes to the API.
 */
export const HostSecret = Jwk.PrivateJwk.annotate({ identifier: "HostSecret" });
export type HostSecret = typeof HostSecret.Type;

/** A new key of a host: the public half for the API and the private one to keep. */
export const generateKey = Effect.gen(function* () {
  const pair = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
  const secret = yield* Schema.decodeEffect(HostSecret)(Redacted.value(pair.privateKey)).pipe(Effect.orDie);
  return { publicKey: publicOf(secret), secret: Redacted.make(secret) };
});

/** The public half of a host's private key, as the API keeps it. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- one value in, one out: a plain conversion.
export const publicOf = (secret: HostSecret): HostKey => ({ kty: "OKP", crv: "Ed25519", x: secret.kty === "OKP" ? secret.x : "" });

const Claims = Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, iat: Schema.Finite, exp: Schema.Finite });
const ProofClaims = Schema.Struct({ ...Claims.fields, purpose: Schema.String, bind: Schema.String });

/** Who signs, for which API, with which key. */
export interface Signing {
  readonly host: string;
  /** The API's origin, the token's `aud`. */
  readonly origin: string;
  readonly secret: Redacted.Redacted<HostSecret>;
  /** Seconds the token is good for: `signedFor` unless a test needs one for longer, at most `tokenLifetime`. */
  readonly lifetime?: number;
}

/**
 * A token of the host for the API at `origin`, signed with its key, good for `signedFor` seconds: a host signs one for
 * each request and socket, so the API never holds anything that works for longer than minutes.
 */
export const token = ({ host, origin, secret, lifetime = signedFor }: Signing) =>
  Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const key = yield* Jwk.importPrivate(secret, "EdDSA");
    return yield* Jwt.sign(Claims, { iss: host, sub: host, aud: origin, iat: now, exp: now + lifetime }, key, { kid: host });
  });

/**
 * A proof that its signer holds the key it shows, for `purpose` (`enroll`, `rotate`) bound to `bind`: the SHA-256 of the
 * code in hex, or the new key's `x`. The API checks it against the key in the same request.
 */
export const proof = ({ host, origin, secret, purpose, bind }: Signing & { readonly purpose: "enroll" | "rotate"; readonly bind: string }) =>
  Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const key = yield* Jwk.importPrivate(secret, "EdDSA");
    return yield* Jwt.sign(ProofClaims, { iss: host, sub: host, aud: origin, iat: now, exp: now + signedFor, purpose, bind }, key, { kid: host });
  });

const at = { host: HostId };

/** For an account, as the owner of its hosts, and for admins of the API. */
export class HostsApi extends HttpApiGroup.make("hosts")
  /** The hosts the account owns. */
  .add(HttpApiEndpoint.get("list", "/v1/hosts", { success: Schema.Array(HostRecord), error: Forbidden }))
  /**
   * Makes the host, owned by the caller's account, or answers it if the caller owns it (or is an admin of the API). 409
   * `Conflict` for an id someone else has, 403 `Forbidden` for an id the API keeps (its default host's, a host that
   * existed before accounts: admins only), and at the most `maxHostsPerAccount` hosts an account owns.
   */
  .add(HttpApiEndpoint.put("put", "/v1/hosts/:host", { params: at, payload: HostRequest, success: HostRecord, error: [BadRequest, Conflict, Forbidden] }))
  .add(HttpApiEndpoint.get("get", "/v1/hosts/:host", { params: at, success: HostRecord, error: [NotFound, Forbidden] }))
  /**
   * Deletes the host: its grants are revoked, so its networks' instances on it stop, and its key and any code are gone.
   * Its id stays its owner's, who may make it again; an admin's delete of that id frees it for anyone. Volumes and
   * configuration are never deleted.
   */
  .add(HttpApiEndpoint.delete("delete", "/v1/hosts/:host", { params: at, success: HttpApiSchema.NoContent, error: [NotFound, Forbidden] }))
  /** A new enrollment code for the host, good once for 15 minutes; an earlier one stops working. */
  .add(HttpApiEndpoint.post("enrollment", "/v1/hosts/:host/enrollments", { params: at, success: EnrollmentCode, error: [NotFound, Forbidden] }))
  /** Revokes the host's key (and any code) at once: its sockets close, and it enrolls again with a new code. */
  .add(HttpApiEndpoint.delete("revokeKey", "/v1/hosts/:host/key", { params: at, success: HttpApiSchema.NoContent, error: [NotFound, Forbidden] })) {}

/**
 * The host enrolling: the code is its credential, so no token. 401 `Unauthorized` for a code that is wrong, spent or
 * out, or a proof that does not check out; 429 `TooManyRequests` past the limit per address.
 */
export class HostEnrollApi extends HttpApiGroup.make("hostEnroll")
  .add(HttpApiEndpoint.post("enroll", "/v1/hosts/:host/enroll", { params: at, payload: EnrollRequest, success: HostRecord, error: [BadRequest, Unauthorized, TooManyRequests] })) {}

/** For a host that shows a token of its key. */
export class HostSelfApi extends HttpApiGroup.make("hostSelf")
  /** The host itself, as its owner sees it: also how it learns whether its key is enrolled. */
  .add(HttpApiEndpoint.get("self", "/v1/hosts/self", { success: HostRecord, error: [NotFound, TooManyRequests] }))
  /** Replaces the host's key, which signs this request, by a new one: the old key stops working at once. */
  .add(HttpApiEndpoint.put("rotate", "/v1/hosts/self/key", { payload: RotateRequest, success: HostRecord, error: [BadRequest, Unauthorized, NotFound, TooManyRequests] })) {}
