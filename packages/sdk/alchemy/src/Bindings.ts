/**
 * What a bundle's bindings are, apart from how a stack plans them and how a server runs them: the contracts, their
 * errors and the names a plan hands the server by. Every module that is in a bundle too imports only this, never Alchemy's
 * engine: `ServerTokenOnServer.ts` and `LoginServerOnServer.ts` are the server's halves, `ServerToken.ts` and
 * `LoginServer.ts` the stack's. A bundle's build puts `OnServer.ts` in place of the package, so what a bundle imports
 * from `@minekube/alchemy` is what it needs on a server, and a binding with no server half (`TrustServers`, a Worker's)
 * does not build into one.
 *
 * A binding pairs a contract with a Layer: the contract names what the program gets (`ServerToken`, `LoginServer`), the
 * Layer how (`ServerTokenInstance`, `LoginServerToken`). At plan the Layer records what the bundle ships with (a
 * Worker's URL, the API's) into its environment through the runtime context, and nothing runs on a JVM; on a server it
 * reads that environment with `Config` and asks the connector.
 */
import type { MinekubeApi } from "@minekube/network/MinekubeApi";
import type * as Binding from "alchemy/Binding";
import { Context, Effect, Schema, String } from "effect";
import type { HttpApiClient } from "effect/http-api";

/** The server has no token to give: the connector gave none, or the server is in no network. `reason` is in its words. */
export class TokenUnavailable extends Schema.TaggedError<TokenUnavailable, { readonly brand: unique symbol }>()("TokenUnavailable", { reason: Schema.String }) {
  override get message() {
    return `No server token: ${this.reason}`;
  }
}

/**
 * A backend of the stack as a server reaches it: where it is, and this server's tokens for it. A token is signed by the
 * server's instance key (the connector holds it, so the bundle holds no secret), names the backend's URL as its audience
 * (so it opens that backend only) and lives 5 minutes: ask for a new one for each connection.
 */
export interface ServerEndpoint {
  readonly url: string;
  readonly token: Effect.Effect<string, TokenUnavailable>;
}

/** What a bundle needs to know of a Worker: its logical id, which the Worker's class carries and a module of its own can state. */
export interface WorkerNamed {
  readonly LogicalId: string;
}

/**
 * `ServerToken(worker)`: the Worker's URL from the stack, and this server's tokens for it. A binding: a stack plans it
 * (`ServerTokenInstance`) by recording the Worker's URL into what the bundle ships with, and a server answers it with its
 * connector's tokens. The Worker trusts them with `TrustServers`.
 *
 * `worker` is the Worker's class, or just its logical id (`{ LogicalId: "Worker" }`, which the class is declared with):
 * a server's bundle cannot carry the module of a Worker (its Alchemy and Cloudflare code are not for a JVM's JS), so a
 * bundle that reaches the Worker names it, and the stack must have declared it before the bundle.
 */
export interface ServerToken extends Binding.Service<ServerToken, "Minekube.ServerToken", (worker: WorkerNamed) => Effect.Effect<ServerEndpoint>> {}

/** The environment key under which a plan hands a server the URL of the Worker `logicalId`. */
export const workerUrlKey = (logicalId: string) => `Minekube_ServerToken_${String.replaceAll(/[^a-zA-Z0-9]/g, "_")(logicalId)}_url`;

/** The Minekube API's client as a login server uses it: the endpoints of `MinekubeApi`, signed in as the server. */
export type LoginClient = HttpApiClient.ForApi<typeof MinekubeApi>;

/**
 * The audience of the tokens a server shows the API as a login server. The connector refuses a token for the API itself
 * and for `minekube` (the connector's own calls are signed by the connector, never with these), so a login server's
 * is its own, and whoever lets login servers in names the same audience in the rule that trusts them.
 */
export const loginAudience = "minekube-login";

/** The environment keys under which a plan hands a server the API and how a player logs in there. */
export const loginKeys = { api: "Minekube_LoginServer_api", command: "Minekube_LoginServer_command" } as const;

/**
 * The Minekube API as this network's login server, which `LoginServerToken` provides: players' login codes and their
 * networks. A program that needs it asks `Effect.serviceOption(LoginServer)`, and runs without where the stack gives it none.
 */
export class LoginServer extends Context.Service<LoginServer, {
  /** The API's client, signed in as this server with its instance token. Made on first use: it builds every endpoint's client. */
  readonly api: Effect.Effect<LoginClient>;
  /** What a player types to log in with `code` at this API: `mk login --code <code>`, naming the API unless it is mk's default. */
  readonly command: (code: string) => string;
}>()("@minekube/alchemy/Bindings/LoginServer") {}
