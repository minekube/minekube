/**
 * The part of the Kubernetes API the host uses, over plain HTTP with Effect's `HttpClient`: server-side apply, create,
 * read, list, delete, a merge patch, a replace with optimistic concurrency (for the `Lease`), and watches. A client
 * library would bring its own HTTP stack, promises and TLS handling for the few endpoints needed here.
 *
 * In a cluster, `inCluster` reaches the API server at `KUBERNETES_SERVICE_HOST` with the pod's service-account token,
 * read again for each request as the kubelet rotates it. The API server's certificate is the cluster's own: the
 * process trusts it through `NODE_EXTRA_CA_CERTS`, which names the mounted `ca.crt`.
 */
import { Array, Config, Context, Duration, Effect, FileSystem, Layer, Option, Record, Redacted, Schema, Stream, String } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

/** How long a request that is not a watch may take. */
const requestTimeout = Duration.seconds(30);

/** The field manager of everything the host applies. */
export const fieldManager = "cloud-games";

/** The kinds the host reads or writes, with where the API serves them. */
export const resources = {
  Namespace: { base: "/api/v1", plural: "namespaces", namespaced: false },
  ConfigMap: { base: "/api/v1", plural: "configmaps", namespaced: true },
  Secret: { base: "/api/v1", plural: "secrets", namespaced: true },
  PersistentVolumeClaim: { base: "/api/v1", plural: "persistentvolumeclaims", namespaced: true },
  Pod: { base: "/api/v1", plural: "pods", namespaced: true },
  ResourceQuota: { base: "/api/v1", plural: "resourcequotas", namespaced: true },
  LimitRange: { base: "/api/v1", plural: "limitranges", namespaced: true },
  StatefulSet: { base: "/apis/apps/v1", plural: "statefulsets", namespaced: true },
  RoleBinding: { base: "/apis/rbac.authorization.k8s.io/v1", plural: "rolebindings", namespaced: true },
  NetworkPolicy: { base: "/apis/networking.k8s.io/v1", plural: "networkpolicies", namespaced: true },
  CiliumNetworkPolicy: { base: "/apis/cilium.io/v2", plural: "ciliumnetworkpolicies", namespaced: true },
  Lease: { base: "/apis/coordination.k8s.io/v1", plural: "leases", namespaced: true },
} as const;
export type Kind = keyof typeof resources;

/** Where an object of `kind` is, or (without `name`) where its list is. */
const pathOf = (kind: Kind, namespace?: string, name?: string) => {
  const { base, plural, namespaced } = resources[kind];
  return `${base}${namespaced && namespace !== undefined ? `/namespaces/${namespace}` : ""}/${plural}${name === undefined ? "" : `/${name}`}`;
};

/** An object as the host writes it: its kind and metadata, the rest as the API's JSON. */
export interface Manifest {
  readonly apiVersion: string;
  readonly kind: Kind;
  readonly metadata: {
    readonly name: string;
    readonly namespace?: string;
    readonly labels?: Readonly<Record<string, string>>;
    readonly annotations?: Readonly<Record<string, string>>;
    readonly resourceVersion?: string;
  };
  readonly [field: string]: unknown;
}

/** What the API answered with a status other than the one asked for: its code, its reason and its message. */
export class KubeError extends Schema.TaggedError<KubeError, { readonly brand: unique symbol }>()("KubeError", {
  status: Schema.Int,
  reason: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `Kubernetes answered ${this.status} ${this.reason}: ${this.detail}`;
  }
}

/** The metadata the host reads of any object. */
export const Metadata = Schema.Struct({
  name: Schema.String,
  namespace: Schema.optionalKey(Schema.String),
  uid: Schema.optionalKey(Schema.String),
  resourceVersion: Schema.optionalKey(Schema.String),
  creationTimestamp: Schema.optionalKey(Schema.String),
  deletionTimestamp: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  annotations: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type Metadata = typeof Metadata.Type;

/** A list: its items still undecoded, and the resourceVersion to watch from. */
const List = Schema.Struct({
  metadata: Schema.optionalKey(Schema.Struct({ resourceVersion: Schema.optionalKey(Schema.String) })),
  items: Schema.Array(Schema.Unknown),
});

/** An event of a watch, its object undecoded. */
export const WatchEvent = Schema.Struct({ type: Schema.String, object: Schema.Unknown });
export type WatchEvent = typeof WatchEvent.Type;

/** The API's own description of a failure. */
const Status = Schema.Struct({ reason: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String) });

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeList = Schema.decodeUnknownEffect(List);
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(WatchEvent));
const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(Status));

/** A label selector of equality terms, as the API takes it. */
export const selectorOf = (labels: Readonly<Record<string, string>>) => Array.join(Array.map(Record.toEntries(labels), ([key, value]) => `${key}=${value}`), ",");

export class Kubernetes extends Context.Service<Kubernetes, {
  /** Server-side apply as the host's field manager, taking over fields others set: the object as the API has it now. */
  readonly apply: (manifest: Manifest) => Effect.Effect<unknown, KubeError>;
  /** Creates `manifest` unless an object of its name is there: whether it made it. */
  readonly create: (manifest: Manifest) => Effect.Effect<boolean, KubeError>;
  /** Replaces the object with `manifest`, refused with 409 when its `resourceVersion` is not the stored one. */
  readonly replace: (manifest: Manifest) => Effect.Effect<unknown, KubeError>;
  /** A JSON merge patch of the object, which must be there. */
  readonly merge: (kind: Kind, namespace: string | undefined, name: string, patch: unknown) => Effect.Effect<unknown, KubeError>;
  /** The object, if it is there. */
  readonly get: (kind: Kind, namespace: string | undefined, name: string) => Effect.Effect<Option.Option<unknown>, KubeError>;
  /** The objects of `kind` the selector picks, in `namespace` or everywhere, and the resourceVersion they were read at. */
  readonly list: (kind: Kind, namespace: string | undefined, selector?: string) => Effect.Effect<{ readonly items: ReadonlyArray<unknown>; readonly resourceVersion: string }, KubeError>;
  /** Deletes the object; one that is gone already counts as deleted. */
  readonly remove: (kind: Kind, namespace: string | undefined, name: string) => Effect.Effect<void, KubeError>;
  /** The changes to the objects the selector picks after `resourceVersion`, until the API ends the watch. */
  readonly watch: (kind: Kind, namespace: string | undefined, options: { readonly selector?: string; readonly resourceVersion: string; readonly timeoutSeconds: number }) => Stream.Stream<WatchEvent, KubeError>;
}>()("@minekube/host-kubernetes/Kubernetes") {}

/** A failure of the request itself, before any answer: status 0. */
const unreachable = (path: string) => (error: { readonly message: string }) => KubeError.make({ status: 0, reason: "Unreachable", detail: `${path}: ${error.message}` });

/** The API's failure in `response`, read from its body. */
const failure = (response: HttpClientResponse.HttpClientResponse, path: string) =>
  Effect.flatMap(Effect.orElseSucceed(response.text, () => ""), (body) => {
    const status = decodeStatus(body);
    return Effect.fail(KubeError.make({
      status: response.status,
      reason: Option.getOrElse(Option.flatMap(status, (s) => Option.fromNullishOr(s.reason)), () => "Unknown"),
      detail: Option.getOrElse(Option.flatMap(status, (s) => Option.fromNullishOr(s.message)), () => `${path}: ${String.slice(body, 0, 300)}`),
    }));
  });

/** The client for the API server at `server`, with the bearer token `token` gives for each request. */
export const layer = <R = never>(options: { readonly server: string; readonly token: Effect.Effect<Redacted.Redacted<string>, KubeError, R> }): Layer.Layer<Kubernetes, never, HttpClient.HttpClient | R> =>
  Layer.effect(
    Kubernetes,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const context = yield* Effect.context<R>();
      const token = Effect.provideContext(options.token, context);
      const server = String.replace(/\/+$/u, "")(options.server);

      /** Sends `request` for `path` with the token: the response when its status is one of `ok`. */
      const send = (request: HttpClientRequest.HttpClientRequest, path: string, ok: ReadonlyArray<number>) =>
        Effect.gen(function* () {
          const bearer = yield* token;
          const response = yield* http.execute(HttpClientRequest.bearerToken(request, bearer)).pipe(Effect.mapError(unreachable(path)));
          if (ok.includes(response.status)) return response;
          return yield* failure(response, path);
        });
      /** A request that is not a watch, answered within `requestTimeout` or failed: a hung connection never holds a reconcile. */
      const timed = (path: string) => <A, R2>(effect: Effect.Effect<A, KubeError, R2>) =>
        Effect.timeoutOrElse(effect, {
          duration: requestTimeout,
          orElse: () => Effect.fail(KubeError.make({ status: 0, reason: "Timeout", detail: `${path}: no answer within ${Duration.format(requestTimeout)}` })),
        });
      const body = (response: HttpClientResponse.HttpClientResponse, path: string) =>
        response.text.pipe(Effect.flatMap(decodeJson), Effect.mapError(unreachable(path)));
      const withJson = (request: HttpClientRequest.HttpClientRequest, value: unknown, contentType: string) =>
        Effect.map(Effect.orDie(encodeJson(value)), (text) => HttpClientRequest.bodyText(request, text, contentType));

      return Kubernetes.of({
        apply: (manifest) =>
          Effect.gen(function* () {
            const path = pathOf(manifest.kind, manifest.metadata.namespace, manifest.metadata.name);
            const request = yield* withJson(
              HttpClientRequest.patch(`${server}${path}`, { urlParams: { fieldManager, force: "true" } }),
              manifest,
              "application/apply-patch+yaml",
            );
            const response = yield* send(request, path, [200, 201]);
            return yield* body(response, path);
          }).pipe(timed(manifest.kind)),
        create: (manifest) =>
          Effect.gen(function* () {
            const path = pathOf(manifest.kind, manifest.metadata.namespace);
            const request = yield* withJson(HttpClientRequest.post(`${server}${path}`, { urlParams: { fieldManager } }), manifest, "application/json");
            const response = yield* send(request, path, [201, 409]);
            return response.status === 201;
          }).pipe(timed(manifest.kind)),
        replace: (manifest) =>
          Effect.gen(function* () {
            const path = pathOf(manifest.kind, manifest.metadata.namespace, manifest.metadata.name);
            const request = yield* withJson(HttpClientRequest.put(`${server}${path}`, { urlParams: { fieldManager } }), manifest, "application/json");
            const response = yield* send(request, path, [200, 201]);
            return yield* body(response, path);
          }).pipe(timed(manifest.kind)),
        merge: (kind, namespace, name, patch) =>
          Effect.gen(function* () {
            const path = pathOf(kind, namespace, name);
            const request = yield* withJson(HttpClientRequest.patch(`${server}${path}`, { urlParams: { fieldManager } }), patch, "application/merge-patch+json");
            const response = yield* send(request, path, [200]);
            return yield* body(response, path);
          }).pipe(timed(kind)),
        get: (kind, namespace, name) =>
          Effect.gen(function* () {
            const path = pathOf(kind, namespace, name);
            const response = yield* send(HttpClientRequest.get(`${server}${path}`), path, [200, 404]);
            if (response.status === 404) return Option.none();
            const json = yield* body(response, path);
            return Option.some(json);
          }).pipe(timed(kind)),
        list: (kind, namespace, selector) =>
          Effect.gen(function* () {
            const path = pathOf(kind, namespace);
            const request = HttpClientRequest.get(`${server}${path}`, { urlParams: selector === undefined ? {} : { labelSelector: selector } });
            const response = yield* send(request, path, [200]);
            const list = yield* body(response, path).pipe(
              Effect.flatMap((json) => decodeList(json).pipe(Effect.mapError((error) => KubeError.make({ status: 200, reason: "Unreadable", detail: `${path}: ${error.message}` })))),
            );
            return { items: list.items, resourceVersion: list.metadata?.resourceVersion ?? "" };
          }).pipe(timed(kind)),
        remove: (kind, namespace, name) => {
          const path = pathOf(kind, namespace, name);
          return Effect.asVoid(send(HttpClientRequest.delete(`${server}${path}`, { urlParams: { propagationPolicy: "Background" } }), path, [200, 202, 404])).pipe(timed(kind));
        },
        watch: (kind, namespace, options) => {
          const path = pathOf(kind, namespace);
          const request = HttpClientRequest.get(`${server}${path}`, {
            urlParams: {
              watch: "true",
              resourceVersion: options.resourceVersion,
              timeoutSeconds: `${options.timeoutSeconds}`,
              ...(options.selector === undefined ? {} : { labelSelector: options.selector }),
            },
          });
          // The API ends a watch after `timeoutSeconds`; one silent well past that is a connection gone dead.
          return Stream.unwrap(Effect.map(send(request, path, [200]).pipe(timed(kind)), (response) =>
            response.stream.pipe(
              Stream.mapError(unreachable(path)),
              Stream.timeout(Duration.seconds(options.timeoutSeconds + 30)),
              Stream.decodeText(),
              Stream.splitLines,
              Stream.filter((line) => String.trim(line).length > 0),
              Stream.mapEffect((line) => decodeEvent(line).pipe(Effect.mapError((error) => KubeError.make({ status: 200, reason: "Unreadable", detail: `${path}: ${error.message}` })))),
            )));
        },
      });
    }),
  );

/** The service-account token of the pod the host runs in, read for each request. */
const serviceAccountToken = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)).pipe(
    Effect.mapBoth({
      onSuccess: (text) => Redacted.make(String.trim(text)),
      onFailure: (error) => KubeError.make({ status: 0, reason: "NoToken", detail: `${file}: ${error.message}` }),
    }),
  );

/** The API server of the cluster the host runs in, as its pod sees it. */
export const inCluster: Layer.Layer<Kubernetes, Config.ConfigError, HttpClient.HttpClient | FileSystem.FileSystem> = Layer.unwrap(
  Effect.gen(function* () {
    const host = yield* Config.String("KUBERNETES_SERVICE_HOST");
    const port = yield* Config.String("KUBERNETES_SERVICE_PORT").pipe(Config.withDefault("443"));
    const server = String.includes(":")(host) ? `https://[${host}]:${port}` : `https://${host}:${port}`;
    return layer({ server, token: serviceAccountToken("/var/run/secrets/kubernetes.io/serviceaccount/token") });
  }),
);
