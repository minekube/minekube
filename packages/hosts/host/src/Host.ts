/**
 * A host runs the managed instances of the networks that granted it: a hoster's API, a Kubernetes cluster, Cloudflare
 * Containers, plain processes. It is a controller, not an RPC handler. The Minekube API holds what each instance is to
 * be and pushes it over one WebSocket per network; the host makes it so, enrolls an instance's key with a one-time
 * token, and says what it saw happen. `Host.make` takes the four things only a host knows, `Host.run` does the rest:
 *
 * - one socket per network, which says what the host serves (`Capabilities`) first and then hears every instance the
 *   host runs there (`Snapshot`) and each change (`Changed`);
 * - one queue per instance, `(network, name)`, which reconciles one desired state at a time, the newest, and retries
 *   with backoff until it succeeds;
 * - what the host sees, posted in batches, in order, by one poster per network, so one network that does not answer
 *   holds up no other; a batch the API refuses for good goes again one observation at a time, so only those it refuses
 *   are dropped, each with a warning;
 * - an instance the host holds that the API no longer assigns it (an orphan) removed only when the API says so: a
 *   fresh `Snapshot` of its network leaves it out, or the network answers the host's observations with 403
 *   `NotGranted`. A 5xx, a timeout, a lost socket or any other refusal never removes anything.
 *
 * The networks it serves come from `HostConnection`, a set that may change while it runs: by default the networks that
 * grant the host, as the API says them live (`grantedNetworks`). Together with every network it still holds an
 * instance of, so that network can say whether its instances are orphans.
 */
import { Assigned, type Capacity, Capabilities, Enrollment, type GrantedNetwork, GrantedNetworks, type InstanceName, NotGranted, type Observed } from "@minekube/network/Instances";
import { NetworkName } from "@minekube/network/Registry";
import { Array, Cause, Context, Duration, Effect, Exit, Fiber, FiberMap, FileSystem, Layer, Option, Queue, Random, Redacted, Schedule, Schema, Scope, Semaphore, Stream, String } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { Socket } from "effect/socket";

/** Something a host or the API it talks to could not do now; `Host.run` tries again. */
export class HostError extends Schema.TaggedError<HostError, { readonly brand: unique symbol }>()("HostError", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/**
 * What the host is to make of one instance: running or stopped as assigned, with its spec; or gone, removed with
 * everything of it but its volumes, up to this generation. A removal needs no spec: an orphan has none the API still
 * knows.
 */
export type Wanted =
  | (Omit<Assigned, "desired"> & { readonly desired: "Running" | "Stopped" })
  | { readonly name: InstanceName; readonly generation: number; readonly desired: "Gone" };

/** An instance the host holds, running or not: the generation it was made for, in its network. */
export interface Held {
  readonly network: string;
  readonly name: string;
  readonly generation: number;
}

/** What the host saw happen to a generation of an instance of `network`. */
export interface Observation {
  readonly network: string;
  readonly observed: Observed;
}

/**
 * Asks the API for a one-time token for the generation being reconciled, which the instance's key shows to join
 * (`connector.json` `join.token`, a file, never an environment variable). A new token voids the last, so enroll only
 * when you hold no unexpired token for this generation. Re-key only when the instance's key is known lost (its volume
 * or disk gone), with `rekey`, the bound key's id (`Assigned.member`): the API lets that key go, compared and set, and
 * the token lets a new key in.
 */
export type Enroll = (options?: { readonly rekey?: string }) => Effect.Effect<Enrollment, HostError>;

/** A host: what it serves, how it makes an instance as wanted, what it holds, and what it sees happen. */
export interface Host<R> {
  /** The platform versions and classes it serves: the API refuses others (`Unsupported`). */
  readonly capabilities: Omit<Capabilities, "_tag">;
  /**
   * Makes the instance as wanted, idempotently for its network, name and generation: `Host.run` calls it again until
   * it succeeds, for every instance after each `Snapshot` too, and with the newest desired state only. A new
   * generation replaces the instance (its volumes stay). `Gone` removes all of it but its volumes; `Host.run` then
   * observes it `Gone`. Observing the state an instance is left in from here keeps the API current after a reconnect.
   */
  readonly reconcile: (network: string, instance: Wanted, enroll: Enroll) => Effect.Effect<void, HostError, R>;
  /** Every instance the host holds, running or not, for finding orphans. */
  readonly inventory: Effect.Effect<ReadonlyArray<Held>, HostError, R>;
  /** What the host sees happen to its instances (a pod watch, process exits): `Starting`, `Running`, `Stopped`, `Failed`. */
  readonly observe: Stream.Stream<Observation, HostError, R>;
  /** How long one `reconcile` may take before it counts as failed and is tried again: 5 minutes unless set. */
  readonly reconcileTimeout?: Duration.Input;
}

/** A host, as `Host.run` runs it. */
export const make = <R>(host: Host<R>): Host<R> => host;

/**
 * How a host reaches the Minekube API: its URL, the host's bearer token (an operator with the role `host` covers it,
 * its subject is the host's id), read again for each request and socket, as a projected token file rotates; and the
 * networks to serve, a set that may change while the host runs.
 */
export class HostConnection extends Context.Service<HostConnection, {
  readonly api: string;
  readonly token: Effect.Effect<Redacted.Redacted<string>, HostError>;
  /** The networks to serve, as a whole set each time it changes. */
  readonly networks: Stream.Stream<ReadonlyArray<string>, HostError>;
  /** Networks whose instances to reconcile again, each as it comes, as after a change of its grant: its socket opens again, for a fresh `Snapshot`. */
  readonly resync: Stream.Stream<string>;
  readonly http: HttpClient.HttpClient;
  readonly webSocket: Socket.WebSocketConstructor["Service"];
}>()("@minekube/host/Host/HostConnection") {}

/**
 * A `HostConnection` to the API at `api`. `token` is read for every request (`tokenFile` reads a file each time).
 * `networks` is the networks to serve: without it, the networks that grant the host, live (`grantedNetworks`); else a
 * fixed list, or a stream of the whole set each time it changes. `resync` names networks to reconcile again, each as it
 * comes, as after a change of its grant. `capacity` is what the host says its grants may add up to, with its read of its
 * networks (`grants`).
 */
export const layer = <R = never>(options: {
  readonly api: string;
  readonly token: Effect.Effect<Redacted.Redacted<string>, HostError, R>;
  readonly networks?: ReadonlyArray<string> | Stream.Stream<ReadonlyArray<string>, HostError, R | HttpClient.HttpClient>;
  readonly resync?: Stream.Stream<string, never, R>;
  readonly capacity?: Capacity | Effect.Effect<Capacity>;
}): Layer.Layer<HostConnection, never, HttpClient.HttpClient | Socket.WebSocketConstructor | R> =>
  Layer.effect(
    HostConnection,
    Effect.gen(function* () {
      const context = yield* Effect.context<R | HttpClient.HttpClient>();
      const api = String.replace(/\/+$/u, "")(options.api);
      const networks = options.networks ?? grantedNetworks({ api, token: options.token, ...(options.capacity === undefined ? {} : { capacity: options.capacity }) });
      return HostConnection.of({
        api,
        token: Effect.provideContext(options.token, context),
        networks: Stream.provideContext(Stream.isStream(networks) ? networks : Stream.make(networks), context),
        resync: Stream.provideContext(options.resync ?? Stream.empty, context),
        http: yield* HttpClient.HttpClient,
        webSocket: yield* Socket.WebSocketConstructor,
      });
    }),
  );

/** The token in `file`, read anew each time: a projected service-account token, or one `mk` renews. */
export const tokenFile = (file: string): Effect.Effect<Redacted.Redacted<string>, HostError, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)).pipe(
    Effect.mapBoth({
      onSuccess: (text) => Redacted.make(String.trim(text)),
      onFailure: (error) => HostError.make({ reason: `The host's token file ${file}: ${error.message}` }),
    }),
  );

/** The backoff before try `failures + 1`: from half a second, doubling, at most `cap`, each with jitter. */
const backoff = (failures: number, cap = 30_000) =>
  Effect.map(Random.nextBetween(0.5, 1), (jitter) => Duration.millis(Math.round(Math.min(cap, 500 * 2 ** Math.max(0, failures - 1)) * jitter)));

const decodeGranted = Schema.decodeUnknownEffect(Schema.fromJsonString(GrantedNetworks));
/** How long a long-poll of the host's networks waits at the API, and how long the host waits for its answer. */
const grantsWait = 25;
const grantsTimeout = Duration.seconds(grantsWait + 15);

/** How the API answered the host's last read of its networks: `Refused` (401 or 403) for a token it does not take. */
export type GrantsStatus = { readonly _tag: "Answered" } | { readonly _tag: "Refused"; readonly reason: string };

/**
 * The networks that grant the host at `api`, each with its grant (the most it may run there), as a whole set each time
 * it or a grant in it changes: a long-poll of `GET /v1/hosts/self/networks` with the host's `token`, read for each
 * request. It never fails and never ends: a request that fails is tried again with backoff, with a warning, and the
 * set stays as it was meanwhile. A token the API refuses (401, 403) is an error in the log, and `status` hears it, as it
 * hears each answer after. `capacity` is what the host says its grants may add up to, with each read: an Effect for
 * one that changes, read anew for each, as a host whose room shrinks by what it keeps besides its grants.
 */
export const grants = <R>(options: {
  readonly api: string;
  readonly token: Effect.Effect<Redacted.Redacted<string>, HostError, R>;
  readonly capacity?: Capacity | Effect.Effect<Capacity>;
  readonly status?: (status: GrantsStatus) => Effect.Effect<void>;
}): Stream.Stream<ReadonlyArray<GrantedNetwork>, never, HttpClient.HttpClient | R> => {
  const status = options.status ?? (() => Effect.void);
  const given = options.capacity;
  /** The capacity as the read's parameters, as the host says it now. */
  const capacityNow = Effect.map(
    given === undefined ? Effect.undefined : Effect.isEffect(given) ? given : Effect.succeed(given),
    (capacity) => capacity === undefined
      ? {}
      : {
        maxRunning: `${capacity.maxRunning}`,
        maxMemoryMiB: `${capacity.maxMemoryMiB}`,
        maxVolumeMiB: `${capacity.maxVolumeMiB}`,
        ...(capacity.freeVolumeMiB === undefined ? {} : { freeVolumeMiB: `${capacity.freeVolumeMiB}` }),
      },
  );
  const url = `${String.replace(/\/+$/u, "")(options.api)}/v1/hosts/self/networks`;
  /** One long-poll past `resourceVersion`; at once without one. */
  const poll = (resourceVersion: number | undefined) =>
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const token = yield* options.token;
      const capacity = yield* capacityNow;
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setUrlParams({ ...capacity, ...(resourceVersion === undefined ? {} : { resourceVersion: `${resourceVersion}`, wait: `${grantsWait}` }) }),
        HttpClientRequest.bearerToken(token),
      );
      const response = yield* http.execute(request).pipe(
        Effect.flatMap((answer) => Effect.map(answer.text, (body) => ({ status: answer.status, body }))),
        Effect.timeoutOrElse({ duration: grantsTimeout, orElse: () => Effect.fail(HostError.make({ reason: `${url} did not answer in time` })) }),
        Effect.mapError((error) => (error._tag === "HostError" ? error : HostError.make({ reason: `${url}: ${error.message}` }))),
      );
      if (response.status === 401 || response.status === 403) {
        const reason = `The API refuses this host's token (${response.status}): ${response.body}`;
        yield* Effect.logError(reason);
        yield* status({ _tag: "Refused", reason });
        return yield* HostError.make({ reason });
      }
      if (response.status !== 200) return yield* HostError.make({ reason: `The API did not say which networks grant this host (${response.status}): ${response.body}` });
      const answer = yield* decodeGranted(response.body).pipe(Effect.mapError(() => HostError.make({ reason: "The API's networks of this host are unreadable" })));
      yield* status({ _tag: "Answered" });
      return answer;
    });
  /** The next answer, however many tries it takes. */
  const next = (resourceVersion: number | undefined) =>
    Effect.gen(function* () {
      let failures = 0;
      while (true) {
        const answer = yield* Effect.result(poll(resourceVersion));
        if (answer._tag === "Success") return answer.success;
        failures += 1;
        yield* Effect.logWarning(`${answer.failure.reason}; asking again`);
        const wait = yield* backoff(failures);
        yield* Effect.sleep(wait);
      }
    });
  return Stream.unfold<number | undefined, GrantedNetworks, never, HttpClient.HttpClient | R>(undefined, (resourceVersion) =>
    Effect.map(next(resourceVersion), (answer) => [answer, answer.resourceVersion] as const)).pipe(
      // A long-poll that waited out answers what the host has already.
      Stream.changesWith((a, b) => a.resourceVersion === b.resourceVersion),
      Stream.map((answer) => answer.networks),
    );
};

/** Whether two lists of names are the same, in order. */
const sameNames = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && Array.every(a, (name, i) => name === b[i]);

/**
 * The names of the networks that grant the host, as `grants` says them, each time that set changes: what `layer`
 * serves when it is given no `networks`.
 */
export const grantedNetworks = <R>(options: {
  readonly api: string;
  readonly token: Effect.Effect<Redacted.Redacted<string>, HostError, R>;
  readonly capacity?: Capacity | Effect.Effect<Capacity>;
  readonly status?: (status: GrantsStatus) => Effect.Effect<void>;
}): Stream.Stream<ReadonlyArray<string>, never, HttpClient.HttpClient | R> =>
  grants(options).pipe(
    Stream.map((networks) => Array.map(networks, ({ network }) => network)),
    Stream.changesWith(sameNames),
  );

const encodeCapabilities = Schema.encodeEffect(Schema.fromJsonString(Capabilities));
/**
 * A message from the API, its instances still undecoded: one instance the host cannot read (a field of a newer API)
 * costs that instance, not the whole `Snapshot`.
 */
const Envelope = Schema.fromJsonString(Schema.Union([
  Schema.TaggedStruct("Snapshot", { instances: Schema.Array(Schema.Unknown) }),
  Schema.TaggedStruct("Changed", { instance: Schema.Unknown }),
]));
const decodeEnvelope = Schema.decodeUnknownEffect(Envelope);
const decodeAssigned = Schema.decodeUnknownEffect(Assigned);
/** The name of an instance the host could not read otherwise. */
const decodeName = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));
/** The API's answer to observations from a host that its network neither grants nor runs anything on. */
const decodeNotGranted = Schema.decodeUnknownOption(Schema.fromJsonString(NotGranted));
const isNotGranted = (body: string) => Option.isSome(decodeNotGranted(body));
const ObservedList = Schema.fromJsonString(Schema.Array(Schema.Unknown));
const decodeEnrollment = Schema.decodeUnknownEffect(Schema.fromJsonString(Enrollment));
const isNetworkName = Schema.is(NetworkName);
/** Whether `name` is a network's name, without narrowing what it is otherwise. */
const isNetwork = (name: string): boolean => isNetworkName(name);

/** Seconds between the host's pings on a socket; one without any frame for `silence` is dead. */
const ping = Duration.seconds(20);
const silence = Duration.seconds(60);
/** How long an API request may take. */
const requestTimeout = Duration.seconds(30);
/** How often the networks of the instances the host holds are read again, for orphans in networks it no longer names. */
const heldEvery = Duration.minutes(1);
/** How long a reconcile may take unless the host says otherwise. */
const reconcileWithin = Duration.minutes(5);

/** `Wanted` as an assignment asks for it. */
const wantedOf = (assigned: Assigned): Wanted => {
  const { desired } = assigned;
  return desired === "Gone" ? { name: assigned.name, generation: assigned.generation, desired } : { ...assigned, desired };
};

/** Why `cause` failed, in one line: the error's message, without its stack. */
const reasonOf = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : globalThis.String(error);
};

const describe = (instance: Wanted) => `${instance.name} (generation ${instance.generation}, ${instance.desired})`;

/** Runs a host for the networks `HostConnection` names and those it holds instances of, until interrupted. */
export const run = <R>(host: Host<R>): Effect.Effect<never, HostError, R | HostConnection> =>
  Effect.scoped(Effect.gen(function* () {
    const connection = yield* HostConnection;
    const scope = yield* Scope.Scope;
    const capabilities = yield* encodeCapabilities({ _tag: "Capabilities", ...host.capabilities }).pipe(
      Effect.mapError((error) => HostError.make({ reason: `The host's capabilities: ${error.message}` })),
    );

    /** A request to the API with the host's token, read now. */
    const send = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.flatMap(connection.token, (token) =>
        connection.http.execute(HttpClientRequest.bearerToken(request, token)).pipe(
          Effect.flatMap((response) => Effect.map(response.text, (body) => ({ status: response.status, body }))),
          Effect.timeoutOrElse({ duration: requestTimeout, orElse: () => Effect.fail(HostError.make({ reason: `${request.url} did not answer in time` })) }),
          Effect.mapError((error) => (error._tag === "HostError" ? error : HostError.make({ reason: `${request.url}: ${error.message}` }))),
        ));
    const at = (path: string) => `${connection.api}${path}`;

    const enroll = (network: string, instance: Wanted): Enroll => (options) =>
      Effect.gen(function* () {
        const payload = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({ generation: instance.generation, ...(options?.rekey === undefined ? {} : { rekey: options.rekey }) }).pipe(Effect.orDie);
        const request = HttpClientRequest.post(at(`/v1/networks/${network}/instances/${instance.name}/enrollments`)).pipe(HttpClientRequest.bodyText(payload, "application/json"));
        const { status, body } = yield* send(request);
        if (status !== 200) return yield* HostError.make({ reason: `The API refused to enroll ${network}/${instance.name} at generation ${instance.generation} (${status}): ${body}` });
        return yield* decodeEnrollment(body).pipe(Effect.mapError(() => HostError.make({ reason: `The API's enrollment for ${network}/${instance.name} is unreadable` })));
      });

    /**
     * Posts what the host saw in `network`, in order: `posted` once the API took it, `orphaned` when it answers 403
     * `NotGranted` (the network neither grants the host nor runs anything on it), `refused` with the API's answer for
     * a refusal that trying again would not change (a 4xx but 408 and 429), else a `HostError` to try again: a 5xx, a
     * timeout, and a 401 or 403 without the API's tag, as a proxy in between answers.
     */
    const post = (network: string, observed: ReadonlyArray<Observed>) =>
      Effect.gen(function* () {
        const payload = yield* Schema.encodeEffect(ObservedList)(observed).pipe(Effect.orDie);
        const request = HttpClientRequest.post(at(`/v1/networks/${network}/observations`)).pipe(HttpClientRequest.bodyText(payload, "application/json"));
        const { status, body } = yield* send(request);
        if (status >= 200 && status < 300) return { _tag: "Posted" } as const;
        if (status === 403 && isNotGranted(body)) return { _tag: "Orphaned" } as const;
        if (status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status)) return { _tag: "Refused", answer: `${status}: ${body}` } as const;
        return yield* HostError.make({ reason: `The API did not take the observations of ${network} (${status}): ${body}` });
      });

    /** Posts `observed` again until the API takes it, refuses it for good, or says the network's instances are orphans. */
    const postUntilAnswered = (network: string, observed: ReadonlyArray<Observed>) =>
      Effect.gen(function* () {
        let failures = 0;
        while (true) {
          const answer = yield* Effect.result(post(network, observed));
          if (answer._tag === "Success") {
            if (answer.success._tag === "Orphaned") yield* removeOrphans(network, new Set());
            return answer.success;
          }
          failures += 1;
          yield* Effect.logWarning(`${answer.failure.message}; posting again`);
          const wait = yield* backoff(failures);
          yield* Effect.sleep(wait);
        }
      });

    const describeObserved = (observed: Observed) => `${observed.name} generation ${observed.generation} ${observed.state}${observed.reason === undefined ? "" : ` (${observed.reason})`}`;

    /**
     * What the host saw in `network`, posted in batches in the order seen by that network's poster. A batch the API
     * refuses for good, as one with an observation it cannot read, goes again one observation at a time, in order: only
     * those it refuses then are dropped, each with a warning.
     */
    const poster = (network: string, queue: Queue.Queue<Observed>) =>
      Stream.fromQueue(queue).pipe(
        Stream.groupedWithin(256, "250 millis"),
        Stream.runForEach((observed) =>
          Effect.gen(function* () {
            const answer = yield* postUntilAnswered(network, observed);
            if (answer._tag !== "Refused") return;
            if (observed.length === 1) {
              return yield* Effect.logWarning(`The API refused the observation ${Array.join(Array.map(observed, describeObserved), ", ")} of ${network} (${answer.answer}), dropped`);
            }
            yield* Effect.logWarning(`The API refused a batch of ${observed.length} observations of ${network} (${answer.answer}); posting each on its own`);
            for (const one of observed) {
              const single = yield* postUntilAnswered(network, [one]);
              if (single._tag === "Refused") yield* Effect.logWarning(`The API refused the observation ${describeObserved(one)} of ${network} (${single.answer}), dropped`);
            }
          })
        ),
      );
    const posters = new Map<string, Queue.Queue<Observed>>();
    const postersLock = yield* Semaphore.make(1);
    /** Hands what the host saw to the poster of its network, which starts with the first observation there. */
    const observeIn = (observation: Observation) =>
      postersLock.withPermits(1)(Effect.gen(function* () {
        if (!isNetwork(observation.network)) return yield* Effect.logWarning(`An observation of ${observation.observed.name} in ${observation.network}, no network name, dropped`);
        const existing = posters.get(observation.network);
        if (existing !== undefined) return yield* Effect.asVoid(Queue.offer(existing, observation.observed));
        const queue = yield* Queue.unbounded<Observed>();
        posters.set(observation.network, queue);
        yield* Queue.offer(queue, observation.observed);
        yield* Effect.forkIn(poster(observation.network, queue), scope);
      }));

    // One queue per instance, which holds only the newest desired state; its worker reconciles one at a time.
    const queues = new Map<string, Queue.Queue<Wanted>>();
    const queuesLock = yield* Semaphore.make(1);
    /** The newest generation the API assigned each instance: a removal of an older one is about an instance gone since. */
    const generations = new Map<string, number>();
    const reconcileTimeout = host.reconcileTimeout ?? reconcileWithin;
    const reconcileOnce = (network: string, instance: Wanted) =>
      host.reconcile(network, instance, enroll(network, instance)).pipe(
        Effect.timeoutOrElse({
          duration: reconcileTimeout,
          orElse: () => Effect.fail(HostError.make({ reason: `it took longer than ${Duration.format(Duration.fromInputUnsafe(reconcileTimeout))}` })),
        }),
      );

    const work = (network: string, key: string, queue: Queue.Queue<Wanted>) =>
      Effect.gen(function* () {
        let instance = yield* Queue.take(queue);
        let failures = 0;
        while (true) {
          const result = yield* Effect.exit(reconcileOnce(network, instance));
          if (Exit.isSuccess(result)) {
            failures = 0;
            if (instance.desired === "Gone") {
              yield* observeIn({ network, observed: { name: instance.name, generation: instance.generation, state: "Gone" } });
              // Done for good unless a new desired state came meanwhile: no worker stays behind for a removed instance.
              const done = yield* queuesLock.withPermits(1)(Effect.gen(function* () {
                if ((yield* Queue.size(queue)) > 0) return false;
                queues.delete(key);
                return true;
              }));
              if (done) return;
            }
            instance = yield* Queue.take(queue);
            continue;
          }
          failures += 1;
          yield* Effect.logWarning(`Reconciling ${network}/${describe(instance)} failed (try ${failures}): ${reasonOf(result.cause)}`);
          const wait = yield* backoff(failures);
          const newer = yield* Effect.timeoutOption(Queue.take(queue), wait);
          if (Option.isSome(newer)) {
            instance = newer.value;
            failures = 0;
          }
        }
      });

    /**
     * Hands `instance` to the queue of its name in `network`, starting its worker if it has none; a removal of a
     * generation older than the newest assigned is dropped.
     */
    const want = (network: string, instance: Wanted) =>
      queuesLock.withPermits(1)(Effect.gen(function* () {
        const key = `${network}/${instance.name}`;
        const newest = generations.get(key) ?? instance.generation;
        if (instance.desired === "Gone" && instance.generation < newest) {
          return yield* Effect.logDebug(`${key}: a removal of generation ${instance.generation} is older than generation ${newest}, dropped`);
        }
        generations.set(key, Math.max(newest, instance.generation));
        const existing = queues.get(key);
        if (existing !== undefined) return yield* Queue.offer(existing, instance);
        const queue = yield* Queue.sliding<Wanted>(1);
        queues.set(key, queue);
        yield* Queue.offer(queue, instance);
        yield* Effect.forkIn(work(network, key, queue), scope);
      }));

    /** Every instance the host holds in `network` but `assigned`, removed: the API said they are orphans. */
    const removeOrphans = (network: string, assigned: ReadonlySet<string>): Effect.Effect<void, never, R> =>
      Effect.gen(function* () {
        const held = yield* host.inventory;
        for (const item of held) {
          if (item.network !== network || assigned.has(item.name) || !isNetworkName(item.network)) continue;
          yield* Effect.logInfo(`${network}/${item.name} is no longer assigned to this host: removing it`);
          yield* want(network, { name: item.name, generation: item.generation, desired: "Gone" });
        }
      }).pipe(Effect.catch((error) => Effect.logWarning(`Orphans of ${network} stay until the next time: ${error.message}`)));

    /** The instances of a message that the host can read; for each it cannot, a warning, and its name if it has one. */
    const readable = (network: string, instances: ReadonlyArray<unknown>) =>
      Effect.gen(function* () {
        const wanted: Array<Wanted> = [];
        const names = new Set<string>();
        let unnamed = false;
        for (const item of instances) {
          const decoded = yield* Effect.result(decodeAssigned(item));
          if (decoded._tag === "Success") {
            wanted.push(wantedOf(decoded.success));
            names.add(decoded.success.name);
            continue;
          }
          const name = decodeName(item);
          if (Option.isSome(name)) names.add(name.value.name);
          else unnamed = true;
          yield* Effect.logWarning(`An instance ${Option.match(name, { onNone: () => "without a name", onSome: ({ name }) => name })} from ${network} is unreadable, skipped: ${decoded.failure.message}`);
        }
        return { wanted, names, unnamed };
      });

    /** One socket to `network`, until it closes or fails: what the host serves first, then what the API says. */
    const connect = (network: string, opened: Effect.Effect<void>) =>
      Effect.scoped(Effect.gen(function* () {
        const token = yield* connection.token;
        const url = `${String.replace(/^http/u, "ws")(connection.api)}/v1/networks/${network}/host`;
        const socket = yield* Socket.makeWebSocket(url, { headers: { authorization: `Bearer ${Redacted.value(token)}` }, openTimeout: "10 seconds" }).pipe(
          Effect.provideService(Socket.WebSocketConstructor, connection.webSocket),
        );
        const pull = yield* Socket.readerString(socket);
        const writer = yield* socket.writer;
        yield* writer.write(capabilities);
        yield* Effect.forkScoped(Effect.repeat(Effect.ignore(writer.write("ping")), { schedule: Schedule.spaced(ping) }));
        while (true) {
          const texts = yield* Effect.timeoutOrElse(pull, { duration: silence, orElse: () => Effect.fail(HostError.make({ reason: "the socket went silent" })) });
          for (const text of texts) {
            if (text === "pong") continue;
            const message = yield* Effect.result(decodeEnvelope(text));
            if (message._tag === "Failure") {
              yield* Effect.logWarning(`A message from ${network} is unreadable, skipped: ${message.failure.message}`);
              continue;
            }
            const envelope = message.success;
            const { wanted, names, unnamed } = yield* readable(network, envelope._tag === "Snapshot" ? envelope.instances : [envelope.instance]);
            for (const instance of wanted) yield* want(network, instance);
            if (envelope._tag !== "Snapshot") continue;
            yield* opened;
            // An instance it could not read may still be assigned: without even its name, no instance is an orphan now.
            if (unnamed) yield* Effect.logWarning(`The orphans of ${network} stay until a Snapshot the host can read whole`);
            else yield* removeOrphans(network, names);
          }
        }
      }));

    /**
     * The socket to `network`, open again after each close with backoff. After a socket failed or closed, the
     * network is asked whether the host's instances there are orphans (403 `NotGranted` to observations), never assumed.
     */
    const session = (network: string) =>
      Effect.gen(function* () {
        let failures = 0;
        while (true) {
          const ended = yield* Effect.exit(connect(network, Effect.sync(() => void (failures = 0))));
          failures += 1;
          const reason = Exit.isFailure(ended) ? reasonOf(ended.cause) : "closed";
          // A WebSocket that the API refuses to open says only that it failed: the API's answer to the observations
          // names why, such as a network that does not grant the host.
          const answer = yield* Effect.result(post(network, []));
          const why = answer._tag === "Failure"
            ? `; ${answer.failure.reason}`
            : answer.success._tag === "Orphaned"
            ? `; the API answers 403 NotGranted: ${network} does not grant this host`
            : answer.success._tag === "Refused"
            ? `; the API answers ${answer.success.answer}`
            : "";
          yield* Effect.logWarning(`The socket to ${network} ended (${reason}${why}); connecting again`);
          if (answer._tag === "Success" && answer.success._tag === "Orphaned") yield* removeOrphans(network, new Set());
          const wait = yield* backoff(failures, 60_000);
          yield* Effect.sleep(wait);
        }
      });

    // The sockets: one per network named or held, opened and closed as that set changes.
    const sessions = yield* FiberMap.make<string>();
    const serving = new Set<string>();
    let named: ReadonlySet<string> = new Set();
    let held: ReadonlySet<string> = new Set();
    const sessionsLock = yield* Semaphore.make(1);
    const serve = sessionsLock.withPermits(1)(Effect.gen(function* () {
      const wanted = new Set([...named, ...held]);
      for (const network of wanted) {
        if (serving.has(network)) continue;
        serving.add(network);
        yield* FiberMap.run(sessions, network, session(network));
      }
      for (const network of serving) {
        if (wanted.has(network)) continue;
        serving.delete(network);
        yield* FiberMap.remove(sessions, network);
      }
    }));

    const valid = (networks: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const [good, bad] = [Array.filter(networks, isNetworkName), Array.filter(networks, (network) => !isNetworkName(network))];
        if (bad.length > 0) yield* Effect.logWarning(`No network names, skipped: ${Array.join(bad, ", ")}`);
        return new Set(good);
      });

    /** The networks the host holds instances of, read again; as they were when it cannot be read. */
    const readHeld = host.inventory.pipe(
      Effect.flatMap((items) => valid(Array.dedupe(Array.map(items, (item) => item.network)))),
      Effect.map((set) => void (held = set)),
      Effect.catch((error) => Effect.logWarning(`What the host holds could not be read: ${error.message}`)),
    );
    // A network that leaves the set, as a revoke takes it out, keeps its socket while the host holds instances there:
    // what the host holds is read again first, so that network can say whether they are orphans.
    // Watched, not left alone: a defect there fails `run`, rather than leave the host serving a set that no longer moves.
    const watching = yield* Effect.forkScoped(
      Stream.runForEach(connection.networks, (networks) =>
        Effect.gen(function* () {
          named = yield* valid(networks);
          yield* readHeld;
          yield* serve;
        })).pipe(Effect.catch((error) => Effect.logWarning(`The networks to serve stay as they are: ${error.message}`))),
    );
    // A network to reconcile again gets a socket of its own anew, and so a Snapshot, which reconciles every instance.
    const resyncing = yield* Effect.forkScoped(Stream.runForEach(connection.resync, (network) =>
      sessionsLock.withPermits(1)(Effect.gen(function* () {
        if (!serving.has(network)) return;
        yield* Effect.logInfo(`Reconciling the instances of ${network} again`);
        yield* FiberMap.run(sessions, network, session(network));
      }))));
    yield* Effect.forkScoped(Effect.repeat(Effect.andThen(readHeld, serve), { schedule: Schedule.spaced(heldEvery) }));

    // What the host sees, to its network's poster; the stream starts again after a failure.
    yield* Effect.forkScoped(Effect.gen(function* () {
      let failures = 0;
      while (true) {
        const ended = yield* Effect.exit(Stream.runForEach(host.observe, observeIn));
        failures += 1;
        yield* Effect.logWarning(`The host's observations ended (${Exit.isFailure(ended) ? reasonOf(ended.cause) : "the stream ended"}); watching again`);
        const wait = yield* backoff(failures);
        yield* Effect.sleep(wait);
      }
    }));

    yield* Fiber.joinAll([watching, resyncing]);
    return yield* Effect.never;
  }));
