/**
 * The server a bundle runs on as an instance of its network. Its connector holds the instance's Ed25519 key and
 * signs short-lived tokens with it, so a service the bundle calls (a Worker, any backend) knows which server of
 * which network calls, with no secret in the bundle.
 */
import { Effect, Schema } from "effect";
import { currentHost } from "./host.ts";

/**
 * The server belongs to no network: it runs no connector (no `connector.json`, a client, Java older than 22), its
 * instance waits to be claimed, or its connector reads a file instead of a registry, so no issuer lists its key.
 */
export class NoNetwork extends Schema.TaggedError<NoNetwork, { readonly brand: unique symbol }>()("NoNetwork", {}) {
  override get message() {
    return "This server belongs to no network: start it with a connector and claim it, or admit it to one";
  }
}

/** For whom a token is. */
export interface TokenOptions {
  /** The service that checks the token, as it expects the `aud` claim: its URL, usually. */
  readonly audience: string;
}

/**
 * A JWT for `audience`, signed with this instance's key and valid for 5 minutes. Its issuer (`iss`) is the network
 * (`<registry>/n/<network>`, whose `/.well-known/openid-configuration` and `/jwks` any JWT library verifies it with),
 * `sub` and the header's `kid` are the instance id, and `labels` holds the instance's labels from its
 * `connector.json` with `minekube.com/platform` and `minekube.com/version`. Ask for a new one for each connection.
 *
 * ```ts
 * const token = yield* Instance.token({ audience: "https://friends.example.workers.dev" });
 * ```
 */
export const token = (options: TokenOptions): Effect.Effect<string, NoNetwork> =>
  Effect.sync(() => currentHost().instanceToken(options.audience)).pipe(
    Effect.filterOrFail((signed): signed is string => signed !== null, () => NoNetwork.make({})),
  );
