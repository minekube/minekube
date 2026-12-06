/**
 * The server a bundle runs on as an instance of its network. Its connector holds the instance's Ed25519 key and
 * signs short-lived tokens with it, so a service the bundle calls (a Worker, any backend) knows which server of
 * which network calls, with no secret in the bundle.
 */
import { Effect, Schema, String } from "effect";
import { currentHost } from "./host.ts";

/**
 * The server belongs to no network: it runs no connector (no `connector.json`, a client, Java older than 22), its
 * instance waits to be claimed, or its connector reads a file instead of a Minekube API, so no issuer lists its key.
 */
export class NoNetwork extends Schema.TaggedError<NoNetwork, { readonly brand: unique symbol }>()("NoNetwork", {}) {
  override get message() {
    return "This server belongs to no network: start it with a connector and claim it, or admit it to one";
  }
}

/**
 * The connector gave no token: the audience is blank, names the Minekube API itself or is `minekube`, or signing failed. `reason` is the
 * connector's own words.
 */
export class TokenFailed extends Schema.TaggedError<TokenFailed, { readonly brand: unique symbol }>()("TokenFailed", { reason: Schema.String }) {
  override get message() {
    return `No instance token: ${this.reason}`;
  }
}

/** For whom a token is. */
export interface TokenOptions {
  /** The service that checks the token, as it expects the `aud` claim: its URL, usually. */
  readonly audience: string;
}

/**
 * A JWT for `audience`, signed with this instance's key and valid for 5 minutes. Its issuer (`iss`) is the network
 * (`<api>/n/<network>`, whose `/.well-known/openid-configuration` and `/jwks` any JWT library verifies it with),
 * `sub` and the header's `kid` are the instance id, and `labels` holds the instance's labels from its
 * `connector.json` with `minekube.com/platform` and `minekube.com/version`. Ask for a new one for each connection.
 * The labels are the server's own claim: a backend decides what a server may do by its instance id, not by them.
 *
 * ```ts
 * const token = yield* Instance.token({ audience: "https://friends.example.workers.dev" });
 * ```
 */
export const token = (options: TokenOptions): Effect.Effect<string, NoNetwork | TokenFailed> =>
  String.isEmpty(String.trim(options.audience))
    ? Effect.fail(TokenFailed.make({ reason: "a token needs an audience: the service that checks it" }))
    : Effect.try({
      try: () => currentHost().instanceToken(options.audience),
      // The connector's refusal comes as the exception the runtime throws for it.
      catch: (error) => TokenFailed.make({ reason: error instanceof Error ? error.message : globalThis.String(error) }),
    }).pipe(
      Effect.filterOrFail((signed): signed is string => signed !== null, () => NoNetwork.make({})),
    );
