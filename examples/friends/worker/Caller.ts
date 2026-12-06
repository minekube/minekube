/**
 * Who calls the Worker: a server of the network, proven by its instance token (`Instance.token` in the bundle). The
 * Worker trusts one issuer, the network's, and one audience, its own URL, both from its configuration and never from
 * the token. Any JWT library checks it; this is `jose`, as in the Minekube docs.
 */
import { Effect, Schema } from "effect";
import { type JWTVerifyGetKey, jwtVerify } from "jose";
import type { Caller } from "./Friends.ts";

/** The token is missing, expired, for someone else, or not from a server of the network. */
export class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()("Unauthorized", { reason: Schema.String }) {}

/** What the backend reads of a verified token. */
const Claims = Schema.Struct({ sub: Schema.String, labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) });

/** Whom the Worker trusts: the network's issuer and its own audience. */
export interface Trust {
  readonly issuer: string;
  readonly audience: string;
  /** The issuer's keys, `createRemoteJWKSet(new URL(`${issuer}/jwks`))`, which caches them. */
  readonly keys: JWTVerifyGetKey;
}

/** The server `token` proves, or why it proves none. */
export const verify = (token: string, trust: Trust) =>
  token === "" ? Effect.fail(Unauthorized.make({ reason: "no token: connect with ?token=<instance token>" })) : Effect.tryPromise({
    try: () => jwtVerify(token, trust.keys, { issuer: trust.issuer, audience: trust.audience, algorithms: ["EdDSA"] }),
    catch: (error) => Unauthorized.make({ reason: error instanceof Error ? error.message : "the token does not verify" }),
  }).pipe(
    Effect.flatMap(({ payload }) =>
      Schema.decodeUnknownEffect(Claims)(payload).pipe(
        Effect.mapBoth({
          onFailure: () => Unauthorized.make({ reason: "the token has no instance in it" }),
          onSuccess: (claims): Caller => ({ instance: claims.sub, labels: claims.labels ?? {} }),
        }),
      )),
  );
