/**
 * Who calls the Worker: a server of the network, proven by its instance token (`Instance.token` in the bundle). The
 * Worker trusts one issuer, the network's, and one audience, its own URL, both from its configuration and never from
 * the token. Any JWT library checks it; this is `jose`, as in the Minekube docs.
 *
 * What the token proves: the key that signed it (`kid`, which must be `sub`) is in the network's key set, so the
 * caller is that server of the network, now. Its `labels` are the server's own claim, fine to show or to route by;
 * decide what a server may do by its instance id instead.
 */
import { Array, Effect, Schema, String } from "effect";
import { type JWTVerifyGetKey, jwtVerify } from "jose";
import type { Caller } from "./Friends.ts";

/** How long a connector's token lasts, in seconds: no connection outlasts it, whatever `exp` a token says. */
const lifetime = 300;

/** The token is missing, expired, for someone else, or not from a server of the network. */
export class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()("Unauthorized", { reason: Schema.String }) {}

/** What the backend reads of a verified token. */
const Claims = Schema.Struct({
  sub: Schema.String,
  iat: Schema.Finite,
  exp: Schema.Finite,
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

/** Whom the Worker trusts: the network's issuer and its own audience. */
export interface Trust {
  readonly issuer: string;
  readonly audience: string;
  /** The issuer's keys, `createRemoteJWKSet(new URL(`${issuer}/jwks`))`, which caches them. */
  readonly keys: JWTVerifyGetKey;
}

/** The second WebSocket protocol a server offers is its token; the first, `friends`, is the one the Worker answers. */
export const protocol = "friends";

/** The token a WebSocket request offers in `Sec-WebSocket-Protocol`: `friends, <token>`. */
export const tokenOf = (offered: string | null) => {
  const [first, token] = Array.map(String.split(offered ?? "", ","), String.trim);
  return first === protocol && token !== undefined ? token : "";
};

/** The server `token` proves, or why it proves none. */
export const verify = (token: string, trust: Trust) =>
  token === "" ? Effect.fail(Unauthorized.make({ reason: "no token: connect with the instance token as the WebSocket's second protocol" })) : Effect.tryPromise({
    try: () =>
      jwtVerify(token, trust.keys, {
        issuer: trust.issuer,
        audience: trust.audience,
        algorithms: ["EdDSA"],
        // A connector's token lasts 5 minutes: one a modified connector made to last longer is refused all the same.
        maxTokenAge: lifetime,
        clockTolerance: "30s",
        requiredClaims: ["sub", "exp", "iat"],
      }),
    catch: (error) => Unauthorized.make({ reason: error instanceof Error ? error.message : "the token does not verify" }),
  }).pipe(
    Effect.flatMap(({ payload, protectedHeader }) =>
      // Every member's key verifies a member's token: only the key id says whose key signed, and it must be `sub`.
      protectedHeader.kid === payload.sub
        ? Schema.decodeUnknownEffect(Claims)(payload).pipe(
          Effect.mapBoth({
            onFailure: () => Unauthorized.make({ reason: "the token has no instance in it" }),
            // A changed connector may sign a fresh `iat` with an `exp` years away: the connection ends by `iat` + 5 minutes.
            onSuccess: (claims): Caller => ({ instance: claims.sub, labels: claims.labels ?? {}, expiresAt: Math.min(claims.exp, claims.iat + lifetime) * 1000 }),
          }),
        )
        : Effect.fail(Unauthorized.make({ reason: "the token's subject is not the key that signed it" }))),
  );
