/**
 * The server a bundle runs on as an instance of its network. Its connector holds the instance's Ed25519 key and
 * signs short-lived tokens with it, so a service the bundle calls (a Worker, any backend) knows which server of
 * which network calls, with no secret in the bundle. It signs the bundle's requests for its network's instances in
 * the Minekube API too, and knows which managed instance the server is.
 */
import { ApiRefused, type ApiRequest, type ApiResponse, ApiUnreachable, Connector, NoNetwork } from "@minekube/network/Connector";
import type { Conflict, Desired, Managed, NoHost, OverQuota, Spec, Unsupported, Wake } from "@minekube/network/Instances";
import { type ApiError, Instances } from "@minekube/network/InstancesClient";
import type { Labels } from "@minekube/network/LabelSelector";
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

/** An input that does not fit its kind's schema: in `ensure`, before anything is sent; in `input`, as the instance got it. */
export class InvalidInput extends Schema.TaggedError<InvalidInput, { readonly brand: unique symbol }>()("InvalidInput", {
  definition: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `The input of ${this.definition} does not fit its schema: ${this.reason}`;
  }
}

/** The instance was ensured as another kind, or as none, than the one whose input is asked for. */
export class WrongDefinition extends Schema.TaggedError<WrongDefinition, { readonly brand: unique symbol }>()("WrongDefinition", {
  expected: Schema.String,
  actual: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    return `This instance is ${this.actual === undefined ? "of no kind" : `a ${this.actual}`}, not a ${this.expected}`;
  }
}

/** A kind's spec: everything but its kind and input, which `define` sets. */
export type KindSpec = Omit<Spec, "definition" | "input">;

/** What `ensure` of a kind changes for one instance: its spec, labels, and whether it starts and wakes. */
export interface KindOverrides {
  readonly spec?: Partial<KindSpec>;
  readonly labels?: Labels;
  readonly initially?: Desired;
  readonly wake?: Wake;
}

/** A kind of instance as `define` makes it. */
export interface Kind<D extends string, A> {
  /** The kind's name, which the spec of each of its instances carries (`spec.definition`). */
  readonly definition: D;
  /**
   * Ensures the managed instance `name` of this kind with `input`, checked by the kind's schema before anything is
   * sent: its default spec and labels, with `overrides` over them. Runs from the start unless `initially` says
   * otherwise.
   */
  readonly ensure: (
    name: string,
    input: A,
    overrides?: KindOverrides,
  ) => Effect.Effect<Managed, InvalidInput | Conflict | NoHost | OverQuota | Unsupported | ApiError, Instances>;
  /**
   * In the instance's own bundle: the input it was ensured with, decoded by the kind's schema. Fails with
   * `NotManaged` on a server that is no managed instance, `WrongDefinition` on one of another kind, and `InvalidInput`
   * for an input the schema refuses.
   */
  readonly input: Effect.Effect<A, NotManaged | SelfUnknown | WrongDefinition | InvalidInput>;
}

/**
 * A kind of instance as code, shared by the bundles that ensure its instances and the bundle that runs on them: its
 * name, the schema of its input, and the default spec and labels of its instances. The labels pick the bundles its
 * instances run (a deployment's selector), and the input reaches only the instance itself, over its control channel.
 *
 * ```ts
 * export const Bedwars = Instance.define("bedwars", {
 *   input: Schema.Struct({ map: Schema.Literals(["castle", "desert"]) }),
 *   spec: { platform: "minestom", version: "2026.12.05a-26.2", resources: { memoryMiB: 1024 }, startWithin: 60 },
 *   labels: { game: "bedwars" },
 * });
 *
 * // In the lobby: a round.
 * yield* Bedwars.ensure("bedwars-7f3a", { map: "castle" });
 * // In the bedwars bundle, on that round's server.
 * const { map } = yield* Bedwars.input;
 * ```
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a kind is made from its name and options; there is no subject to pipe.
export const define = <const D extends string, A, I extends Schema.Json>(
  definition: D,
  options: {
    readonly input: Schema.Codec<A, I>;
    readonly spec: KindSpec;
    readonly labels?: Labels;
  },
): Kind<D, A> => {
  const invalid = (error: Schema.SchemaError) => InvalidInput.make({ definition, reason: error.message });
  const encode = Schema.encodeEffect(options.input);
  const decode = Schema.decodeUnknownEffect(options.input);
  return {
    definition,
    ensure: (name, input, overrides) =>
      Effect.gen(function* () {
        const encoded = yield* Effect.mapError(encode(input), invalid);
        const instances = yield* Instances;
        return yield* instances.ensure(name, {
          spec: { ...options.spec, ...overrides?.spec, definition, input: encoded },
          labels: { ...options.labels, ...overrides?.labels },
          ...(overrides?.initially === undefined ? {} : { initially: overrides.initially }),
          ...(overrides?.wake === undefined ? {} : { wake: overrides.wake }),
        });
      }),
    input: Effect.gen(function* () {
      const instance = yield* self;
      if (instance.definition !== definition) {
        return yield* WrongDefinition.make({ expected: definition, ...(instance.definition === undefined ? {} : { actual: instance.definition }) });
      }
      return yield* Effect.mapError(decode(instance.input), invalid);
    }),
  };
};
