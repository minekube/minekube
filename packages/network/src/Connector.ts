/**
 * What a bundle asks its server's connector for: the network the server is in, and requests to the Minekube API for
 * that network's instances, which the connector signs with the instance's key (`Instance.apiRequest`). A service, so
 * `Instances.layerSelf` reaches the API through it without knowing the runtime: every bundle has it (`Bundle.make`
 * provides the runtime's), and a test provides its own. Its own module, free of the API's schemas, as every bundle
 * carries it.
 */
import { Context, type Effect, Schema } from "effect";

/**
 * The server belongs to no network: it runs no connector (no `connector.json`, a client, Java older than 22), its
 * instance waits to be claimed, or its connector reads a file instead of a Minekube API, so no issuer lists its key.
 */
export class NoNetwork extends Schema.TaggedError<NoNetwork, { readonly brand: unique symbol }>()("NoNetwork", {}) {
  override get message() {
    return "This server belongs to no network: start it with a connector and claim it, or admit it to one";
  }
}

/** The connector refused a request before sending it: a bundle may ask only for its own network's instances. */
export class ApiRefused extends Schema.TaggedError<ApiRefused, { readonly brand: unique symbol }>()("ApiRefused", { reason: Schema.String }) {
  override get message() {
    return `The connector refused the request: ${this.reason}`;
  }
}

/** The request went out, but no answer came: the API was unreachable or too slow, or the connector stopped. */
export class ApiUnreachable extends Schema.TaggedError<ApiUnreachable, { readonly brand: unique symbol }>()("ApiUnreachable", { reason: Schema.String }) {
  override get message() {
    return `No answer from the Minekube API: ${this.reason}`;
  }
}

/** A request to the instances of this server's own network in the Minekube API. */
export interface ApiRequest {
  readonly method: "GET" | "PUT" | "PATCH" | "DELETE";
  /** The path with its query, `/v1/networks/<this network>/instances[/<name or id>][?…]`. */
  readonly path: string;
  /** JSON, for `PUT` and `PATCH`. */
  readonly body?: string;
}

/** The API's answer, whatever its status: what the status means is the caller's to read. */
export interface ApiResponse {
  readonly status: number;
  /** The answer's `Retry-After` in seconds, when it named one (a `429`). */
  readonly retryAfter?: number;
  readonly body: string;
}

/** The server's connector, as a bundle reaches it. */
export class Connector extends Context.Service<Connector, {
  /** The network the server is in now; a rejoin changes it, so ask each time. */
  readonly network: Effect.Effect<string, NoNetwork>;
  /** A request for the network's instances, signed by the connector; the answer whatever its status. */
  readonly request: (request: ApiRequest) => Effect.Effect<ApiResponse, NoNetwork | ApiRefused | ApiUnreachable>;
}>()("@minekube/network/Connector") {}
