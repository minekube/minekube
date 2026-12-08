/**
 * `Instances`, a network's instances as code: ensure, get, list, set, delete, watch and wait until ready. One
 * implementation, the HTTP client of `MinekubeApi`, reached two ways:
 *
 * - `Instances.layer({ api, network })`, over HTTP with a `Credential`: an account's or admin's bearer token (`mk`, a
 *   script), or a key that signs as a member of the network (a Worker with an instance key);
 * - `Instances.layerSelf` in a bundle, through its server's `Connector`, which signs each request with the instance's
 *   key and allows only the server's own network: the bundle holds no credential.
 *
 * Refusals are decoded by their tag, never by their status (403 is `Forbidden`, `NoHost` and `OverQuota`). A caller
 * that asks too often is told when to ask again (429, `Retry-After`): the client waits that long and asks again, a few
 * times, before it gives up.
 */
import { Array, Clock, Context, Duration, Effect, Layer, Option, Redacted, Schema, Stream, String } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { type ApiRequest, Connector } from "./Connector.ts";
import type { NotFound } from "./Errors.ts";
import {
  type Change,
  type Conflict,
  type EnsureRequest,
  type InstanceList,
  InstanceRecord,
  type Managed,
  type NoHost,
  type Occupied,
  type OverQuota,
  type Unsupported,
} from "./Instances.ts";
import type { LabelSelector } from "./LabelSelector.ts";
import { MinekubeApi } from "./MinekubeApi.ts";
import { AnyFailReason, proof, proofHeaders } from "./Registry.ts";

/**
 * The API could not be asked, or refused for a reason other than the instance's own: no answer, a credential it does
 * not take (401) or a network the caller may not manage (403 `Forbidden`), asking too often for too long (429), an
 * answer the client cannot read, a server in no network.
 */
export class ApiError extends Schema.TaggedError<ApiError, { readonly brand: unique symbol }>()("ApiError", {
  reason: Schema.String,
  /** The tag of the API's refusal, when the API refused (`Unauthorized`, `Forbidden`, ...). */
  refusal: Schema.optionalKey(Schema.String),
  /** The URL that gave no answer at all, when nothing answered there. */
  unreachable: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    return this.reason;
  }
}

/** The instance failed before it was ready; its phase says why (`reason`). */
export class Failed extends Schema.TaggedError<Failed, { readonly brand: unique symbol }>()("Failed", {
  instance: Schema.String,
  reason: Schema.optionalKey(AnyFailReason),
}) {
  override get message() {
    return `The instance ${this.instance} failed${this.reason === undefined ? "" : ` (${this.reason})`}`;
  }
}

/** The instance was not ready in time. */
export class Timeout extends Schema.TaggedError<Timeout, { readonly brand: unique symbol }>()("Timeout", { instance: Schema.String, after: Schema.String }) {
  override get message() {
    return `The instance ${this.instance} was not ready after ${this.after}`;
  }
}

/** `Instances.watch`: one managed instance by name, or the list a selector picks. */
export interface Watch {
  (name: string): Stream.Stream<Managed, NotFound | Rejoined | ApiError>;
  (options: { readonly selector?: LabelSelector }): Stream.Stream<InstanceList, Rejoined | ApiError>;
}

/**
 * The server joined another network while a bundle watched its old network's instances: a watch follows one
 * network's resource versions, and the connector asks only for the network the server is in now.
 */
export class Rejoined extends Schema.TaggedError<Rejoined, { readonly brand: unique symbol }>()("Rejoined", { watched: Schema.String, now: Schema.String }) {
  override get message() {
    return `The server joined another network (${this.now}) while it watched the instances of ${this.watched}`;
  }
}

/** The longest a long-poll waits for a change: the API answers after 25 s at most. */
const longPoll = 25;
const unchangedPause = Duration.seconds(1);

/** A network's instances. */
export class Instances extends Context.Service<Instances, {
  /**
   * Creates the managed instance `name`, or answers it if it has this spec. Another spec is `Conflict` (change it with
   * `set`); `initially`, `wake` and `labels` count only when it creates.
   */
  readonly ensure: (name: string, request: EnsureRequest) => Effect.Effect<Managed, Conflict | NoHost | OverQuota | Unsupported | ApiError>;
  /** An instance by its name (managed) or key id (joined). */
  readonly get: (ref: string) => Effect.Effect<InstanceRecord, NotFound | ApiError>;
  /**
   * The network's instances, both kinds, those the selector picks if one is given; with the network's
   * `resourceVersion`, from which `watch({ selector })` goes on.
   */
  readonly list: (selector?: LabelSelector) => Effect.Effect<InstanceList, ApiError>;
  /**
   * Changes what `change` names: `desired` starts and stops it, `spec` replaces it (a new generation), `labels` change
   * its bundles. Stopping or replacing it with players on is `Occupied`, unless `force`. `ifRevision` is the
   * compare-and-set precondition: the change is made only if the instance is still at that `revision` (which moves
   * with its spec, desired state, labels and a wake, not with its status), else `Conflict`.
   */
  readonly set: (ref: string, change: Change) => Effect.Effect<Managed, Conflict | Occupied | NoHost | OverQuota | Unsupported | NotFound | ApiError>;
  /** Deletes a managed instance by its name; takes a joined one out of the network by its key id. */
  readonly delete: (ref: string, options?: { readonly ifGeneration?: number }) => Effect.Effect<void, Conflict | NotFound | ApiError>;
  /**
   * `watch(name)`: the managed instance as it is, then again on every change, by long-poll (one request in flight
   * while it waits; in a bundle, a server's watches have 8 long-polls at once between them, and more wait for a place); ends with `NotFound` once it is gone, and at once for a network that
   * does not exist, when an account's token asks (its reason says which). `watch({ selector })`: the list as it is, then again on
   * every change of what it shows, an instance gone included, after the list's `resourceVersion`. Either fails with
   * `Rejoined` once the server is in another network than the one it began watching.
   */
  readonly watch: Watch;
  /** The managed instance once it is `Ready`; `Failed` if it fails first, `Timeout` after `timeout`. */
  readonly ready: (name: string, timeout: Duration.Input) => Effect.Effect<Managed, Failed | NotFound | Timeout | Rejoined | ApiError>;
}>()("@minekube/network/InstancesClient/Instances") {
  /** Over HTTP at `api`, for the network named, as the `Credential` proves. */
  static get layer(): (options: { readonly api: string; readonly network: string }) => Layer.Layer<Instances, never, HttpClient.HttpClient | Credential> {
    return layer;
  }

  /** In a bundle: through its server's connector, for the network the server is in at each request. */
  static get layerSelf(): Layer.Layer<Instances, never, Connector> {
    return layerSelf;
  }
}

/** How requests prove who calls: a bearer token (an account, an admin), or a signature with a member's key. */
export class Credential extends Context.Service<Credential, {
  readonly authorize: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<HttpClientRequest.HttpClientRequest, ApiError>;
}>()("@minekube/network/InstancesClient/Credential") {}

/** A bearer token: a session's access token (`mk login`), or an admin's token of the API's issuer. */
export const bearer = (token: Redacted.Redacted<string>): Layer.Layer<Credential> =>
  Layer.succeed(Credential, Credential.of({ authorize: (request) => Effect.succeed(HttpClientRequest.bearerToken(request, token)) }));

/**
 * A member's key: `id` is the instance id (its Ed25519 public key, hex), and `sign` signs a message with the private
 * key (Ed25519). Each request is signed anew, as the API takes a signature for a minute.
 */
export const signed = (key: {
  readonly id: string;
  readonly sign: (message: Uint8Array) => Effect.Effect<Uint8Array, ApiError>;
}): Layer.Layer<Credential> =>
  Layer.succeed(Credential, Credential.of({
    authorize: (request) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const signature = yield* key.sign(new TextEncoder().encode(proof(key.id, at)));
        const hex = Array.join(Array.map(Array.fromIterable(signature), (byte) => String.padStart(byte.toString(16), 2, "0")), "");
        return HttpClientRequest.setHeaders(request, { [proofHeaders.id]: key.id, [proofHeaders.at]: `${at}`, [proofHeaders.signature]: hex });
      }),
  }));

type Client = HttpApiClient.ForApi<typeof MinekubeApi, ApiError>;

/** What an error says, for an `ApiError`. */
/** The tag of an API's refusal, as the client decoded it. */
const refusalOf = (error: unknown): { readonly refusal?: string } =>
  typeof error === "object" && error !== null && "_tag" in error && "reason" in error && typeof error._tag === "string" && typeof error.reason === "string"
    ? { refusal: error._tag }
    : {};

const describe = (error: unknown): string => {
  // The connector's own words, when it refused or found no network, rather than the transport's.
  if (error instanceof HttpClientError.HttpClientError && error.reason._tag === "TransportError" && error.reason.cause instanceof Error) {
    return error.reason.cause.message;
  }
  if (typeof error === "object" && error !== null && "_tag" in error && "reason" in error && typeof error.reason === "string") {
    return `${globalThis.String(error._tag)}: ${error.reason}`;
  }
  return error instanceof Error ? error.message : globalThis.String(error);
};

const isApiError = Schema.is(ApiError);

/** The URL a request got no answer from, when it got none. */
const unreachableOf = (error: unknown) =>
  error instanceof HttpClientError.HttpClientError && error.reason._tag === "TransportError" ? { unreachable: error.reason.request.url } : {};

const hasTag = <E, K extends string>(error: E, tags: ReadonlyArray<K>): error is Extract<E, { readonly _tag: K }> =>
  typeof error === "object" && error !== null && "_tag" in error && Array.some(tags, (tag) => tag === error._tag);

/** Keeps the refusals the operation names, and makes every other failure an `ApiError`. */
const keeping = <const K extends string>(...tags: ReadonlyArray<K>) =>
<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Extract<E, { readonly _tag: K }> | ApiError, R> =>
  Effect.mapError(effect, (error) => (hasTag(error, tags) ? error : isApiError(error) ? error : ApiError.make({ reason: describe(error), ...refusalOf(error), ...unreachableOf(error) })));

/** How often a 429 is waited out before it counts, and how long without a `Retry-After` (the API's window). */
const retriesAfterTooMany = 5;
const defaultRetryAfter = 10;

/** Asks again after `Retry-After` seconds when the API answers 429, a few times; then the 429 is the answer. */
const retryingAfter = <E, R>(client: HttpClient.HttpClient.With<E, R>): HttpClient.HttpClient.With<E, R> =>
  HttpClient.makeWith<never, never, E, R>(
    (request) =>
      Effect.flatMap(request, (request) => {
        const attempt = (left: number): Effect.Effect<HttpClientResponse.HttpClientResponse, E, R> =>
          Effect.flatMap(client.execute(request), (response) => {
            if (response.status !== 429 || left === 0) return Effect.succeed(response);
            const seconds = Number(response.headers["retry-after"]);
            const wait = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) : defaultRetryAfter;
            return Effect.flatMap(Effect.sleep(Duration.seconds(wait)), () => attempt(left - 1));
          });
        return attempt(retriesAfterTooMany);
      }),
    Effect.succeed,
  );

const sameInstances = Schema.toEquivalence(Schema.Array(InstanceRecord));

const managedOnly = (record: InstanceRecord): Effect.Effect<Managed, ApiError> =>
  record._tag === "Managed"
    ? Effect.succeed(record)
    : Effect.fail(ApiError.make({ reason: `${record.member.id} joined its network by itself: only a managed instance changes` }));

/** The service over `client`, for the network `network` names at each request. */
const make = (client: Client, network: Effect.Effect<string, ApiError>) => {
  const at = (ref: string) => Effect.map(network, (network) => ({ network, ref }));
  const getIn = (network: string, ref: string, query: { readonly after?: number; readonly wait?: number } = {}) =>
    client.instances.get({ params: { network, ref }, query }).pipe(keeping("NotFound"));
  const get = (ref: string) => Effect.flatMap(network, (network) => getIn(network, ref));
  /** Fails with `Rejoined` once the network the requests go to is no longer `watched`. */
  const stillIn = (watched: string) =>
    Effect.flatMap(network, (now) => (now === watched ? Effect.void : Effect.fail(Rejoined.make({ watched, now }))));
  /**
   * A long-poll of `watched`, whose failure is `Rejoined` when the server joined another network meanwhile: the
   * connector then refuses the old network's instances, which is the rejoin, not a refusal.
   */
  const polling = <A, E>(watched: string, poll: Effect.Effect<A, E | ApiError>) =>
    Effect.catchTag(stillIn(watched).pipe(Effect.andThen(poll)), "ApiError", (error) => Effect.andThen(stillIn(watched), Effect.fail(error)));
  /**
   * The next version of `name` in `network` after `after`, by long-polls until one answers with a change. The API
   * answers an unchanged instance after `wait`; a pause after each such answer keeps an API that answers at once from
   * being asked in a loop.
   */
  const changed = (network: string, name: string, after: number) =>
    Effect.gen(function* () {
      while (true) {
        const record = yield* polling(network, Effect.flatMap(getIn(network, name, { after, wait: longPoll }), managedOnly));
        if (record.resourceVersion > after) return record;
        yield* Effect.sleep(unchangedPause);
      }
    });
  const listIn = (network: string, selector: LabelSelector | undefined, poll: { readonly after?: number; readonly wait?: number } = {}) =>
    client.instances.list({ params: { network }, query: { ...(selector === undefined ? {} : { selector }), ...poll } }).pipe(keeping<never>());
  /** The list after `after`, by long-polls as `changed` asks for one instance. */
  const listChanged = (network: string, selector: LabelSelector | undefined, after: number) =>
    Effect.gen(function* () {
      while (true) {
        const list = yield* polling(network, listIn(network, selector, { after, wait: longPoll }));
        if (list.resourceVersion > after) return list;
        yield* Effect.sleep(unchangedPause);
      }
    });
  /** What `first` reads, then each `next` after the resource version seen last. */
  const following = <A extends { readonly resourceVersion: number }, E>(first: Effect.Effect<A, E>, next: (after: number) => Effect.Effect<A, E>) =>
    Stream.unfold(Option.none<number>(), (after) =>
      Effect.map(Option.match(after, { onNone: () => first, onSome: next }), (value) => [value, Option.some(value.resourceVersion)] as const));
  // In the network of its start: a resource version counts within one network only, and a connector asks only for the
  // network its server is in now, so a server that joins another network ends the watch with Rejoined.
  function watch(name: string): Stream.Stream<Managed, NotFound | Rejoined | ApiError>;
  function watch(options: { readonly selector?: LabelSelector }): Stream.Stream<InstanceList, Rejoined | ApiError>;
  function watch(target: string | { readonly selector?: LabelSelector }): Stream.Stream<Managed | InstanceList, NotFound | Rejoined | ApiError> {
    return Stream.unwrap(Effect.map(network, (network): Stream.Stream<Managed | InstanceList, NotFound | Rejoined | ApiError> => {
      if (typeof target === "string") return following(Effect.flatMap(getIn(network, target), managedOnly), (after) => changed(network, target, after));
      const { selector } = target;
      // A long-poll answers when anything of the network changed; a list that shows the same as the last is no change.
      return following(listIn(network, selector), (after) => listChanged(network, selector, after)).pipe(
        Stream.changesWith((last, next) => sameInstances(last.instances, next.instances)),
      );
    }));
  }
  return Instances.of({
    ensure: (name, request) =>
      Effect.flatMap(at(name), (params) => client.instances.ensure({ params, payload: request })).pipe(keeping("Conflict", "NoHost", "OverQuota", "Unsupported")),
    get: (ref) => get(ref),
    list: (selector) => Effect.flatMap(network, (network) => listIn(network, selector)),
    set: (ref, change) =>
      Effect.flatMap(at(ref), (params) => client.instances.set({ params, payload: change })).pipe(
        keeping("Conflict", "Occupied", "NoHost", "OverQuota", "Unsupported", "NotFound"),
      ),
    delete: (ref, options) =>
      Effect.flatMap(at(ref), (params) => client.instances.delete({ params, query: options?.ifGeneration === undefined ? {} : { ifGeneration: options.ifGeneration } })).pipe(
        Effect.asVoid,
        keeping("Conflict", "NotFound"),
      ),
    watch,
    ready: (name, timeout) =>
      watch(name).pipe(
        Stream.mapEffect((record) =>
          record.phase === "Failed" ? Effect.fail(Failed.make({ instance: name, ...(record.reason === undefined ? {} : { reason: record.reason }) })) : Effect.succeed(record)
        ),
        Stream.filter((record) => record.phase === "Ready"),
        Stream.runHead,
        // The watch ends only by failing, with NotFound once the instance is gone.
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(ApiError.make({ reason: `The watch of ${name} ended` })), onSome: Effect.succeed })),
        Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(Timeout.make({ instance: name, after: Duration.format(Duration.fromInputUnsafe(timeout)) })) }),
      ),
  });
};

/** Over HTTP at `api`, for the network named, as the `Credential` proves. */
export const layer = (options: { readonly api: string; readonly network: string }): Layer.Layer<Instances, never, HttpClient.HttpClient | Credential> =>
  Layer.effect(
    Instances,
    Effect.gen(function* () {
      const credential = yield* Credential;
      const http = yield* HttpClient.HttpClient;
      const client = yield* HttpApiClient.makeWith(MinekubeApi, {
        baseUrl: options.api,
        // Authorized anew for each attempt: a signature holds for a minute only.
        httpClient: retryingAfter(HttpClient.mapRequestEffect(http, credential.authorize)),
      });
      return make(client, Effect.succeed(options.network));
    }),
  );

const methods: ReadonlyArray<ApiRequest["method"]> = ["GET", "PUT", "PATCH", "DELETE"];
const isMethod = (method: string): method is ApiRequest["method"] => Array.some(methods, (allowed) => allowed === method);

const parsesAsJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isJson = (body: string) => Option.isSome(parsesAsJson(body));

/** Statuses whose answers have no body, as `Response` takes them. */
const bodiless = new Set([101, 204, 205, 304]);

/**
 * HTTP through the connector: the request's path and query and its JSON body, signed and sent by the connector; the
 * answer its status, its `Retry-After` and its body. The connector passes no other header on, so an answer is JSON or,
 * for the API's plain-text refusals, text.
 */
const throughConnector = (connector: typeof Connector.Service): HttpClient.HttpClient =>
  HttpClient.make((request, url) => {
    const method = request.method;
    const transport = (cause: unknown, description: string) =>
      new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause, description }) });
    if (!isMethod(method)) return Effect.fail(transport(undefined, `a bundle sends no ${method} request to the API`));
    const body = request.body._tag === "Uint8Array" ? { body: request.body.text ?? new TextDecoder().decode(request.body.body) } : {};
    return connector.request({ method, path: `${url.pathname}${url.search}`, ...body }).pipe(
      Effect.mapError((cause) => transport(cause, cause.message)),
      Effect.flatMap((answer) =>
        Effect.try({
          // A status Response refuses (below 200, above 599) is a failed request, not a defect.
          try: () =>
            HttpClientResponse.fromWeb(
              request,
              new Response(bodiless.has(answer.status) ? null : answer.body, {
                status: answer.status,
                headers: {
                  "content-type": isJson(answer.body) ? "application/json" : "text/plain; charset=utf-8",
                  ...(answer.retryAfter === undefined ? {} : { "retry-after": globalThis.String(answer.retryAfter) }),
                },
              }),
            ),
          catch: (cause) => transport(cause, `the API answered with status ${answer.status}`),
        })
      ),
    );
  });

/** In a bundle: through its server's connector, for the network the server is in at each request. */
export const layerSelf: Layer.Layer<Instances, never, Connector> = Layer.effect(
  Instances,
  Effect.gen(function* () {
    const connector = yield* Connector;
    const client = yield* HttpApiClient.makeWith(MinekubeApi, {
      // The connector sends it to its own API: only the path and query count.
      baseUrl: "http://connector.invalid",
      httpClient: retryingAfter(throughConnector(connector)),
    });
    return make(client, Effect.mapError(connector.network, (missing) => ApiError.make({ reason: missing.message })));
  }),
);
