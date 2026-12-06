/**
 * The server a bundle runs on as an instance of its network. Its connector holds the instance's Ed25519 key and
 * signs short-lived tokens with it, so a service the bundle calls (a Worker, any backend) knows which server of
 * which network calls, with no secret in the bundle. It signs the bundle's requests for its network's instances in
 * the Minekube API too, and knows which managed instance the server is.
 */
import { NetworkName } from "@minekube/network/Registry";
import { Clock, Duration, Effect, Schema, String } from "effect";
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

/** The server is no managed instance: it joined its network itself (an invite, a claim, a trust rule), or runs no connector. */
export class NotManaged extends Schema.TaggedError<NotManaged, { readonly brand: unique symbol }>()("NotManaged", {}) {
  override get message() {
    return "This server is no managed instance: it joined its network itself, or runs no connector";
  }
}

/** The API did not say within 10 s whether the server is a managed instance: its control channel is not up. */
export class SelfUnknown extends Schema.TaggedError<SelfUnknown, { readonly brand: unique symbol }>()("SelfUnknown", {}) {
  override get message() {
    return "The Minekube API has not said within 10 s whether this server is a managed instance: its connector has not reached it";
  }
}

/** Which managed instance a server is, as its network's API said: its name, generation, kind and the kind's input. */
export const Self = Schema.Struct({
  name: Schema.String,
  generation: Schema.Int,
  /** The kind (`Instance.define`) the instance was ensured as. */
  definition: Schema.optionalKey(Schema.String),
  /** The kind's input, encoded; only this instance gets it. */
  input: Schema.optionalKey(Schema.Json),
}).annotate({ identifier: "Self" });
export type Self = typeof Self.Type;

/** What the connector knows: which managed instance this is, that it is none, or nothing yet. */
const Management = Schema.Union([
  Schema.TaggedStruct("Managed", Self.fields),
  Schema.TaggedStruct("NotManaged", {}),
  Schema.TaggedStruct("Unknown", {}),
]);

const decodeManagement = Schema.decodeEffect(Schema.fromJsonString(Management));

/** How long `self` waits for the API to say, and how often it asks the connector meanwhile. */
const selfWithin = Duration.seconds(10);
const selfEvery = Duration.millis(100);

/** The connector's answer now; without a connector, never managed. */
const management = Effect.suspend(() => {
  const json = currentHost().instanceSelf();
  // The connector writes what the API sent, checked against the same schema: anything else is a defect.
  return json === null ? Effect.succeed({ _tag: "NotManaged" as const }) : Effect.orDie(decodeManagement(json));
});

/**
 * Which managed instance this server is: its name, generation, and the kind and input it was ensured with. Fails with
 * `NotManaged` on a server that joined its network itself. Until its connector heard from the API (a woken server's
 * bundles start before that), it waits, up to 10 s, then fails with `SelfUnknown`.
 *
 * ```ts
 * const { name, input } = yield* Instance.self;
 * ```
 */
export const self: Effect.Effect<Self, NotManaged | SelfUnknown> = Effect.gen(function* () {
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(selfWithin);
  while (true) {
    const known = yield* management;
    if (known._tag === "Managed") {
      const { _tag, ...instance } = known;
      return instance;
    }
    if (known._tag === "NotManaged") return yield* NotManaged.make({});
    if ((yield* Clock.currentTimeMillis) >= deadline) return yield* SelfUnknown.make({});
    yield* Effect.sleep(selfEvery);
  }
});

const decodeNetwork = Schema.decodeUnknownEffect(NetworkName);

/**
 * The network this server is in now, as its connector knows it: the one its tokens are issued by and its
 * `apiRequest`s go to. Fails with `NoNetwork` while it is in none. Asks the connector each time, since a server that
 * leaves its network and joins another is in the other from then on.
 *
 * ```ts
 * const network = yield* Instance.network;
 * yield* Instance.apiRequest({ method: "GET", path: `/v1/networks/${network}/instances` });
 * ```
 */
export const network: Effect.Effect<typeof NetworkName.Type, NoNetwork> = Effect.suspend(() => {
  const name = currentHost().instanceNetwork();
  // The connector names the network the API welcomed it into, a NetworkName: anything else is a defect.
  return name === null ? Effect.fail(NoNetwork.make({})) : Effect.orDie(decodeNetwork(name));
});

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
  readonly body: string;
}

/**
 * Asks the Minekube API for this server's own network's instances, as the server: the connector signs the request
 * with the instance's key, which never leaves it, so the bundle holds no credential. The answer comes on the server
 * thread, whatever its status.
 *
 * What the connector sends, and nothing else (anything else fails with `ApiRefused`, unsent):
 * - `GET /v1/networks/<this network>/instances`, with the query key `selector`;
 * - `GET /v1/networks/<this network>/instances/<name or id>`, with `after` and `wait` (a long-poll of up to 25 s);
 * - `PUT` and `PATCH` there with a JSON `body` of at most 256 KiB, and `DELETE` there with `ifGeneration`.
 *
 * A server has at most 16 requests in flight, shared by all its bundles: one more fails at once with `ApiRefused`
 * ("too many requests in flight"), so wait for an answer before asking again. An answer is at most 8 MiB. Fails with
 * `NoNetwork` on a server in no network, and with `ApiUnreachable` when no answer came.
 *
 * ```ts
 * const { status, body } = yield* Instance.apiRequest({ method: "GET", path: "/v1/networks/my-network/instances" });
 * ```
 */
export const apiRequest = (request: ApiRequest): Effect.Effect<ApiResponse, NoNetwork | ApiRefused | ApiUnreachable> =>
  Effect.try({
    try: () => currentHost().apiRequest(request.method, request.path, request.body ?? null),
    // The connector's refusal comes as the exception the runtime throws for it.
    catch: (error) => ApiRefused.make({ reason: error instanceof Error ? error.message : globalThis.String(error) }),
  }).pipe(
    Effect.flatMap((future): Effect.Effect<ApiResponse, NoNetwork | ApiUnreachable> =>
      future === null
        ? Effect.fail(NoNetwork.make({}))
        : Effect.callback<ApiResponse, ApiUnreachable>((resume) => {
          future.whenComplete((answer, failure) =>
            resume(
              answer === null
                ? Effect.fail(ApiUnreachable.make({ reason: failure instanceof Error ? failure.message : globalThis.String(failure) }))
                : Effect.succeed({ status: answer.getStatus(), body: answer.getBody() }),
            ));
        })
    ),
  );
