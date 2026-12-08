/**
 * A Worker's trust in the servers of a network: `Minekube.TrustServers(network)` in a Worker's constructor gives a
 * verifier for the instance tokens those servers show (`ServerToken`, on their side), and `TrustServersJwks` is the
 * Layer that answers it from the network's issuer at the stack's API: its key set at `<api>/n/<network>/jwks`, read
 * again a minute after it was, which a Worker's own isolate keeps (`jose`).
 *
 * The Worker trusts what its stack gives it and never what a request or a token says: the issuer is the network's
 * (recorded at plan into the Worker's environment), the audience the Worker's own URL (`Worker.URL`, which Alchemy
 * resolves once the Worker exists), the algorithm EdDSA. What a token proves is which server of the network calls, now:
 * the key that signed it must be the one named by `sub` and the network's key set must still list it, so a server that
 * left the network stops verifying once the key set is read again. Its labels are the server's own claim; decide what a
 * server may do by its instance id.
 */
import { Worker } from "@alchemy.run/cloudflare/Workers";
import * as Binding from "alchemy/Binding";
import { CurrentRuntimeContext, type RuntimeContext } from "alchemy/RuntimeContext";
import { Config, Effect, Layer, Schema, String } from "effect";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { Network } from "./Network.ts";

/** How long a connector's token lasts, in seconds: no connection outlasts it, whatever `exp` a token says. */
const lifetime = 300;

/** The token is missing, expired, for someone else, or not from a server of the network. */
export class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()("Unauthorized", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** The server a verified token proves. */
export interface VerifiedServer {
  /** The server's instance id: its key, which only it holds, and what a backend decides what it may do by. */
  readonly instance: string;
  /** The server's own claim of its labels: fine to show or to route by, never to decide what it may do. */
  readonly labels: { readonly [label: string]: string };
  /** When a connection made with the token must end (Unix ms): 5 minutes after the token was made at the latest, whatever its `exp`. */
  readonly expiresAt: number;
}

/** What a verifier needs of the services where it runs: the Worker's `verify` asks for the runtime context to read its URL. */
export interface ServerVerifier<R = RuntimeContext> {
  /** The network's issuer, which the token's `iss` must be. */
  readonly issuer: string;
  /** The server `token` proves, or why it proves none. */
  readonly verify: (token: string) => Effect.Effect<VerifiedServer, Unauthorized, R>;
}

/** What the backend reads of a verified token. */
const Claims = Schema.Struct({
  sub: Schema.String,
  iat: Schema.Finite,
  exp: Schema.Finite,
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

/**
 * A verifier of the tokens `issuer` signed for `audience`, with the keys `keys` gives. `audience` is asked for each token:
 * a Worker knows its own URL only once it handles a request.
 */
export const verifier = <R>(options: { readonly issuer: string; readonly audience: Effect.Effect<string, never, R>; readonly keys: JWTVerifyGetKey }): ServerVerifier<R> => ({
  issuer: options.issuer,
  verify: (token) =>
    Effect.gen(function* () {
      const audience = yield* options.audience;
      const { payload, protectedHeader } = yield* Effect.tryPromise({
        try: () =>
          jwtVerify(token, options.keys, {
            issuer: options.issuer,
            audience,
            algorithms: ["EdDSA"],
            // A connector's token lasts 5 minutes: one a changed connector made to last longer is refused all the same.
            maxTokenAge: lifetime,
            clockTolerance: "30s",
            requiredClaims: ["sub", "exp", "iat"],
          }),
        catch: (error) => Unauthorized.make({ reason: error instanceof Error ? error.message : "the token does not verify" }),
      });
      // Every member's key verifies a member's token: only the key id says whose key signed, and it must be `sub`.
      if (protectedHeader.kid !== payload.sub) return yield* Unauthorized.make({ reason: "the token's subject is not the key that signed it" });
      const claims = yield* Schema.decodeUnknownEffect(Claims)(payload).pipe(Effect.mapError(() => Unauthorized.make({ reason: "the token has no instance in it" })));
      // A changed connector may sign a fresh `iat` with an `exp` years away: the connection ends by `iat` + 5 minutes.
      return { instance: claims.sub, labels: claims.labels ?? {}, expiresAt: Math.min(claims.exp, claims.iat + lifetime) * 1000 } satisfies VerifiedServer;
    }),
});

/**
 * `TrustServers(network)`: a verifier for the instance tokens of the network's servers. A binding: a stack plans it
 * (`TrustServersJwks`) by recording the network's issuer into the Worker's environment, and the Worker answers it by
 * reading the network's key set. A server's side is `ServerToken`.
 */
export interface TrustServers extends Binding.Service<TrustServers, "Minekube.TrustServers", (network: Network) => Effect.Effect<ServerVerifier>> {}
export const TrustServers = Binding.Service<TrustServers>("Minekube.TrustServers");

/** The environment key under which a plan hands a Worker the issuer of the network `logicalId`. */
const issuerKey = (logicalId: string) => `Minekube_TrustServers_${String.replaceAll(/[^a-zA-Z0-9]/g, "_")(logicalId)}_issuer`;

/** The key set is read again at most a minute after it was, so a server that left stops verifying within a minute. */
const keysMaxAge = 60_000;

/** What a plan gives a program in place of a verifier: nothing is verified while a stack plans. */
const planned: ServerVerifier = { issuer: "http://plan.invalid", verify: () => Effect.fail(Unauthorized.make({ reason: "nothing is verified while a stack plans" })) };

/** `TrustServers` in a Worker: the network's issuer recorded at plan, its key set read from the issuer's `/jwks` on the Worker. */
export const TrustServersJwks = Layer.effect(TrustServers, Effect.gen(function* () {
  // The Worker's own URL as Alchemy resolves it: the audience of the tokens meant for it.
  const audience = yield* Worker.URL;
  return Effect.fn(function* (network: Network) {
    const key = issuerKey(network.LogicalId);
    if (globalThis.__ALCHEMY_RUNTIME__ !== true) {
      const context = yield* CurrentRuntimeContext;
      if (context !== undefined) yield* context.set(key, network.issuer);
      return planned;
    }
    const issuer = yield* Config.String(key).pipe(Effect.orDie);
    return verifier({ issuer, audience, keys: createRemoteJWKSet(new URL(`${issuer}/jwks`), { cacheMaxAge: keysMaxAge }) });
  });
}));
