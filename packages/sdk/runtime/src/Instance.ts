/**
 * The server a bundle runs on as an instance of its network. Its connector holds the instance's Ed25519 key and
 * signs short-lived tokens with it, so a service the bundle calls (a Worker, any backend) knows which server of
 * which network calls, with no secret in the bundle. It signs the bundle's requests for its network's instances in
 * the Minekube API too, and knows which managed instance the server is.
 */
import { ApiRefused, type ApiRequest, type ApiResponse, ApiUnreachable, Connector, NoNetwork } from "@minekube/network/Connector";
import type { NetworkName } from "@minekube/network/Registry";
import { Clock, Duration, Effect, Schedule, Schema, Semaphore, String } from "effect";
import { type ApiAnswer, currentHost } from "./host.ts";

export { ApiRefused, type ApiRequest, type ApiResponse, ApiUnreachable, NoNetwork };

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

/** The server is no managed instance: it joined its network itself (an invite, a claim, an OIDC rule's join), or runs no connector. */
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

/** Which managed instance a server is, as its network's API said: its name, generation and the input it was ensured with. */
export const Self = Schema.Struct({
  name: Schema.String,
  generation: Schema.Int,
  /** What the project's own code made of its input (`encode`); only this instance gets it. */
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
 * Which managed instance this server is: its name, generation, and the input it was ensured with. Fails with
 * `NotManaged` on a server that joined its network itself. Until its connector heard from the API (a woken server's
 * bundles start before that), it waits, up to 10 s, then fails with `SelfUnknown`.
 *
 * ```ts
 * const { name, generation } = yield* Instance.self;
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
  // The network the API welcomed the connector into, by its name.
  const name = currentHost().instanceNetwork();
  return name === null ? Effect.fail(NoNetwork.make({})) : Effect.succeed(name);
});

/** What the runtime's answer says, as a bundle reads it. */
const response = (answer: ApiAnswer): ApiResponse => {
  const retryAfter = answer.getRetryAfter();
  return { status: answer.getStatus(), ...(retryAfter >= 0 ? { retryAfter } : {}), body: answer.getBody() };
};

/**
 * Asks the Minekube API for this server's own network's instances, as the server: the connector signs the request
 * with the instance's key, which never leaves it, so the bundle holds no credential. The answer comes on the server
 * thread, whatever its status.
 *
 * What the connector sends, and nothing else (anything else fails with `ApiRefused`, unsent):
 * - `GET /v1/networks/<this network>/instances`, with the query keys `selector`, `after` and `wait`;
 * - `GET /v1/networks/<this network>/instances/<name or id>`, with `after` and `wait`;
 * - `PUT` and `PATCH` there with a JSON `body` of at most 256 KiB, and `DELETE` there with `ifGeneration`.
 *
 * `wait` makes a long-poll of at most 25 s. A server has at most 16 requests in flight, shared by all its bundles, and
 * at most 8 of them long-polls: one more fails at once with `ApiRefused` ("too many requests in flight", "too many
 * long-polls in flight"), so wait for an answer before asking again; `connector`, which `Instances` uses, queues
 * long-polls instead. Interrupting the request ends it in the connector and frees its place. An answer is at most 8 MiB, with `retryAfter` when the API named one. Fails with `NoNetwork`
 * on a server in no network, and with `ApiUnreachable` when no answer came.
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
                : Effect.succeed(response(answer)),
            ));
          // An interrupted fiber no longer waits: the connector ends the request and frees its place.
          return Effect.sync(() => void future.cancel(false));
        })
    ),
  );

/** As many long-polls as the connector lets a server have at once ("too many long-polls in flight" past them). */
const maxLongPolls = 8;

/** The bundle's long-polls through `connector`, every `Instances.layerSelf` of it in one queue. */
const longPolls = Semaphore.makeUnsafe(maxLongPolls);

const isLongPoll = (request: ApiRequest) => /[?&]wait=/u.test(request.path);

/** The connector refused a long-poll because the server's other bundles hold every place for one. */
const placesTaken = (error: NoNetwork | ApiRefused | ApiUnreachable) =>
  error._tag === "ApiRefused" && String.includes("too many long-polls in flight")(error.reason);

/**
 * A long-poll waits for a place instead of failing: in the bundle's queue first, then, while the server's other
 * bundles hold the connector's places, asked again every 250 ms. Interrupted, it leaves the queue.
 */
const queued = (request: ApiRequest) =>
  isLongPoll(request)
    ? longPolls.withPermit(Effect.retry(apiRequest(request), { while: placesTaken, schedule: Schedule.spaced("250 millis") }))
    : apiRequest(request);

/**
 * This server's connector as `Instances.layerSelf` reaches it: `network` and `apiRequest`, a long-poll queued until
 * the connector has a place for it, so a bundle may watch or await (`ready`) more instances at once than the 8
 * long-polls a server has. Every bundle has it (`Paper.make`, `Minestom.make`).
 */
export const connector = Connector.of({ network, request: queued });

/** An input that does not fit its schema: in `encode`, before anything is sent; in `input`, as the instance got it. */
export class InvalidInput extends Schema.TaggedError<InvalidInput, { readonly brand: unique symbol }>()("InvalidInput", {
  reason: Schema.String,
}) {
  override get message() {
    return `The input does not fit its schema: ${this.reason}`;
  }
}

/**
 * The input to send with `ensure` (`spec.input`): `value` encoded by `schema`, checked before anything is sent. The
 * input reaches only the instance itself, over its control channel, never its host. What an instance is made of (its
 * platform, memory, labels) is the project's own function building a request, with the input beside it.
 *
 * ```ts
 * const Round = Schema.Struct({ map: Schema.Literals(["castle", "desert"]) });
 *
 * // In the lobby: a round.
 * const instances = yield* Instances;
 * yield* instances.ensure("round-7f3a", {
 *   spec: { ...Minestom.spec({ memoryMiB: 1024 }), input: yield* Instance.encode(Round, { map: "castle" }) },
 *   labels: { game: "bedwars" },
 * });
 * // In the bedwars bundle, on that round's server.
 * const { map } = yield* Instance.input(Round);
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the schema is the subject of both forms, and the value its input: a call reads best as `encode(Round, value)`.
export const encode = <A, I extends Schema.Json>(schema: Schema.Codec<A, I>, value: A): Effect.Effect<I, InvalidInput> =>
  Effect.mapError(Schema.encodeEffect(schema)(value), (error) => InvalidInput.make({ reason: error.message }));

/**
 * In the instance's own bundle: the input it was ensured with, decoded by `schema`. Fails with `NotManaged` on a server
 * that is no managed instance, `SelfUnknown` while its connector has not heard from the API, and `InvalidInput` for an
 * input the schema refuses (or none).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the schema is the whole argument: `input(Round)`.
export const input = <A, I>(schema: Schema.Codec<A, I>): Effect.Effect<A, NotManaged | SelfUnknown | InvalidInput> =>
  Effect.flatMap(self, (instance) =>
    Effect.mapError(Schema.decodeUnknownEffect(schema)(instance.input), (error) => InvalidInput.make({ reason: error.message })));
