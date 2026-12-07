/**
 * The Kubernetes host: a network's managed instances as objects in a namespace of its own, on `@minekube/host` like
 * any other host (`Objects.ts` says what the objects are).
 *
 * - Everything is applied server-side as the field manager `cloud-games`, from the level of what the API assigns, so
 *   a reconcile that failed half way is simply run again.
 * - Running is a StatefulSet of 1 replica, stopped one of 0. A new generation stops the pod of the old one, waits
 *   until it is gone, then applies the new one: two servers of one instance never run at once (and the volumes are
 *   ReadWriteOncePod besides). A running server is left alone: a reconcile of the generation it runs changes nothing
 *   of its pod, so a host restart or a moved image tag never restarts it.
 * - The key is in the instance's Secret, which only `Gone` deletes, not on a volume: a server that stops and starts,
 *   with or without volumes, starts with its key and joins quietly. The host derives the key's id from it, so it knows
 *   exactly when the key the API has bound is lost (the Secret gone, or holding no key or another one): only then
 *   does it re-key (`rekey`, the bound key's id).
 * - A token is asked for only when the API has no key bound for the generation (`enroll`) or for a re-key, and only
 *   when the Secret holds no key with a token of this generation that is still good. A token written while the server runs restarts
 *   its pod, which then reads it.
 * - What pods do comes from a watch of each namespace's pods (`Pods.ts`); `Stopped` once the pod of a stopped
 *   instance is gone.
 * - Volumes are PersistentVolumeClaims the host creates and never deletes; a namespace goes with the last instance
 *   only once no claim is left in it.
 */
import { Host } from "@minekube/host";
import type { InstancePlatform, Observed } from "@minekube/network/Instances";
import { Array, Clock, Duration, Effect, FiberMap, Option, Queue, Record, Schedule, Schema, Scope, Semaphore, Stream, String } from "effect";
import { Digest, Signature } from "effect/crypto";
import { Base64, Hex } from "effect/encoding";
import { type Kind, Kubernetes, Metadata } from "./Kubernetes.ts";
import * as Objects from "./Objects.ts";
import { annotations, labels, managedBy } from "./Objects.ts";
import * as Pods from "./Pods.ts";

/** How the Kubernetes host is set up. */
export interface KubernetesHostOptions extends Objects.Setup {
  /** Images are `<images><platform>:<version>`, e.g. `ghcr.io/minekube/minekube-` for `ghcr.io/minekube/minekube-paper:26.3`. */
  readonly images: string;
  /** The platform versions it serves: the images of each are there. */
  readonly versions: Readonly<Record<InstancePlatform, ReadonlyArray<string>>>;
  /** Resolves an image tag to the image by its digest. */
  readonly resolveImage: (image: string) => Effect.Effect<string, { readonly message: string }>;
  /** How long a stopping pod may take to go, its grace period included. Default 2 minutes. */
  readonly stopWithin?: Duration.Input;
  /** How often the host looks for the namespaces it made, to watch their pods. Default 30 s. */
  readonly namespacesEvery?: Duration.Input;
}

const StatefulSet = Schema.Struct({ metadata: Metadata, spec: Schema.optionalKey(Schema.Struct({ replicas: Schema.optionalKey(Schema.Int) })) });
const Secret = Schema.Struct({ metadata: Metadata, data: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) });
type Secret = typeof Secret.Type;
const Named = Schema.Struct({ metadata: Metadata });
const decodeStatefulSet = Schema.decodeUnknownOption(StatefulSet);
const decodeSecret = Schema.decodeUnknownOption(Secret);
const decodeNamed = Schema.decodeUnknownOption(Named);
const Claim = Schema.Struct({
  metadata: Metadata,
  spec: Schema.optionalKey(Schema.Struct({ resources: Schema.optionalKey(Schema.Struct({ requests: Schema.optionalKey(Schema.Struct({ storage: Schema.optionalKey(Schema.String) })) })) })),
});
const decodeClaim = Schema.decodeUnknownOption(Claim);
/** A quantity of storage in MiB, as the host writes them (`Mi`) or a cluster might (`Gi`); others count as 0. */
const mebibytes = (quantity: string) => {
  const match = /^(\d+)(Mi|Gi)$/u.exec(quantity);
  if (match === null) return 0;
  const amount = Number.parseInt(match[1] ?? "0", 10);
  return match[2] === "Gi" ? amount * 1024 : amount;
};
const decodePod = Schema.decodeUnknownOption(Pods.Pod);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

/** A token is still good to start with when it lasts at least this long. */
const tokenMargin = 60_000;

/** The generation an object was made for, from its label. */
const generationOf = (metadata: Metadata) => Option.filter(Option.some(Number.parseInt(metadata.labels?.[labels.generation] ?? "", 10)), Number.isInteger);

/**
 * Which token an instance needs now: none while the Secret holds a key and a token for it of this generation that is
 * still good; a token for a new key while the API has none bound (`Enroll`); a re-key of the bound key when the
 * Secret's key is not it (`Rekey`), its key lost. Never a re-key of the key the Secret holds, and never a second one
 * for a message older than the re-key: the token the first wrote is held.
 */
export const tokenFor = (instance: { readonly enroll: boolean; readonly member: string | undefined; readonly keyId: string | undefined; readonly holdsToken: boolean }) => {
  if (instance.holdsToken) return { _tag: "None" } as const;
  if (instance.enroll) return { _tag: "Enroll" } as const;
  if (instance.member === undefined || instance.keyId === instance.member) return { _tag: "None" } as const;
  return { _tag: "Rekey", key: instance.member } as const;
};

const decodeText = (value: string | undefined) =>
  Option.getOrElse(Option.flatMap(Option.fromUndefinedOr(value), (text) => Option.getSuccess(Base64.decodeString(text))), () => "");

/**
 * What an instance's Secret holds now: its key (the seed; its id is derived from it, never taken from an annotation)
 * and the key, generation and end of its token.
 */
export const heldIn = (secret: Option.Option<Secret>) =>
  Option.match(secret, {
    onNone: () => ({ key: undefined, tokenKeyId: undefined, token: "", tokenGeneration: -1, tokenExpiresAt: 0, tokenWrittenAt: 0, resourceVersion: undefined }),
    onSome: ({ metadata, data }) => {
      const key = decodeText(data?.["instance.key"]);
      return {
        key: key === "" ? undefined : key,
        /** The id of the key the token was written with: only to tell whether the token is still the key's. */
        tokenKeyId: metadata.annotations?.[annotations.keyId],
        token: decodeText(data?.["join.token"]),
        tokenGeneration: Number.parseInt(metadata.annotations?.[annotations.tokenGeneration] ?? "-1", 10),
        tokenExpiresAt: Number.parseInt(metadata.annotations?.[annotations.tokenExpiresAt] ?? "0", 10),
        tokenWrittenAt: Number.parseInt(metadata.annotations?.[annotations.tokenWrittenAt] ?? "0", 10),
        resourceVersion: metadata.resourceVersion,
      };
    },
  });

/** The Kubernetes host, for `Host.run`, while the scope is open: it watches the pods of its namespaces meanwhile. */
export const make = Effect.fn("KubernetesHost.make")(function* (options: KubernetesHostOptions) {
  const kube = yield* Kubernetes;
  const digest = yield* Digest.Digest;
  const signature = yield* Signature.Signature;
  const scope = yield* Scope.Scope;
  const objects = Objects.make(options);
  const seen = yield* Queue.unbounded<Host.Observation>();
  const stopWithin = Duration.fromInputUnsafe(options.stopWithin ?? "2 minutes");
  const hostSelector = `${labels.host}=${options.hostNamespace}`;
  const managedSelector = `minekube.com/managed-by=${managedBy["minekube.com/managed-by"]},${hostSelector}`;

  const hash = (text: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
  const namespaceOf = (network: string) => Effect.map(hash(network), (hashed) => Objects.namespaceOf({ prefix: options.namespacePrefix, network, hash: hashed }));
  const objectOf = (name: string) => Effect.map(hash(name), Objects.instanceObject);
  const fail = (reason: string) => Host.HostError.make({ reason });
  /**
   * One lock per network, around what reads or changes the network as a whole: its namespace and ceiling objects, the
   * ceiling check with the start it allows, and the removal of its namespace.
   */
  const locks = new Map<string, Semaphore.Semaphore>();
  const exclusive = (network: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const existing = locks.get(network);
      const lock = existing ?? Semaphore.makeUnsafe(1);
      if (existing === undefined) locks.set(network, lock);
      return lock.withPermits(1)(effect);
    });
  /**
   * How many reconciles of each network that may make an instance there run now: its namespace is not removed
   * meanwhile, though the instance they make has no ConfigMap yet to keep it.
   */
  const making = new Map<string, number>();
  const counted = (network: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => void making.set(network, (making.get(network) ?? 0) + 1)),
      () => effect,
      () =>
        Effect.sync(() => {
          const left = (making.get(network) ?? 1) - 1;
          if (left > 0) making.set(network, left);
          else making.delete(network);
        }),
    );
  /** What the host last said of each instance, so the pod watch says only what changed. */
  const last = new Map<string, string>();
  const saidOf = (observed: Observed) => `${observed.generation}/${observed.state}/${observed.reason ?? ""}`;
  const observe = (network: string, observed: Observed) =>
    Effect.suspend(() => {
      last.set(`${network}/${observed.name}`, saidOf(observed));
      return Effect.asVoid(Queue.offer(seen, { network, observed }));
    });

  // The pods of each namespace the host made, watched while it is there; what each says, observed when it changes.
  const watches = yield* FiberMap.make<string>();
  const watched = new Set<string>();
  const report = (pod: Pods.Pod) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const observation = Pods.observationAt(now)(pod);
      if (Option.isNone(observation)) return;
      const { network, observed } = observation.value;
      if (last.get(`${network}/${observed.name}`) === saidOf(observed)) return;
      yield* observe(network, observed);
    });
  const reportItem = (item: unknown) => Option.match(decodePod(item), { onNone: () => Effect.void, onSome: report });
  const watchPods = (namespace: string) =>
    Effect.gen(function* () {
      while (true) {
        const listed = yield* kube.list("Pod", namespace, managedSelector);
        yield* Effect.forEach(listed.items, reportItem, { concurrency: 1, discard: true });
        // The API ends a watch after its timeout; the next round lists again, which also tells how long a pod has
        // waited for a node.
        const events = kube.watch("Pod", namespace, { selector: managedSelector, resourceVersion: listed.resourceVersion, timeoutSeconds: 60 });
        yield* Stream.runForEach(events, (event) => (event.type === "ADDED" || event.type === "MODIFIED" ? reportItem(event.object) : Effect.void));
      }
    }).pipe(
      Effect.tapError((error) => Effect.logDebug(`Watching the pods of ${namespace}: ${error.message}`)),
      Effect.retry({ schedule: Schedule.spaced("2 seconds") }),
    );
  const watch = (namespace: string) =>
    Effect.gen(function* () {
      if (watched.has(namespace)) return;
      watched.add(namespace);
      yield* FiberMap.run(watches, namespace, watchPods(namespace));
    });
  const unwatch = (namespace: string) =>
    Effect.gen(function* () {
      watched.delete(namespace);
      yield* FiberMap.remove(watches, namespace);
    });
  /** The namespaces this host made. */
  const namespaces = Effect.map(kube.list("Namespace", undefined, hostSelector), (list) =>
    Array.flatMapNullishOr(list.items, (item) => Option.getOrUndefined(Option.map(decodeNamed(item), ({ metadata }) => metadata.name))));
  yield* Effect.forkIn(
    Effect.repeat(
      Effect.gen(function* () {
        const names = yield* namespaces;
        const found = new Set(names);
        for (const name of found) yield* watch(name);
        for (const name of Array.fromIterable(watched)) if (!found.has(name)) yield* unwatch(name);
      }).pipe(Effect.catch((error) => Effect.logWarning(`The host's namespaces could not be read: ${error.message}`))),
      { schedule: Schedule.spaced(options.namespacesEvery ?? "30 seconds") },
    ),
    scope,
  );

  /** The network's namespace and everything in it the host decides, the RoleBinding first: its rights there. */
  const ensureNetwork = (network: string, namespace: string) =>
    Effect.gen(function* () {
      yield* Effect.forEach(objects.network(network, namespace), kube.apply, { concurrency: 1, discard: true });
      yield* watch(namespace);
    });

  /**
   * The object of `kind` there, decoded: none only when it is not there. One the host cannot read fails the reconcile,
   * rather than pass for missing: a Secret taken for gone would re-key a live member.
   */
  const read = <A>(kind: Kind, namespace: string, name: string, decode: (input: unknown) => Option.Option<A>) =>
    Effect.flatMap(kube.get(kind, namespace, name), (found) =>
      Option.match(found, {
        onNone: () => Effect.succeedNone,
        onSome: (json) => Option.match(decode(json), { onNone: () => Effect.fail(fail(`${kind} ${namespace}/${name} is not as the host wrote it`)), onSome: Effect.succeedSome }),
      }));
  const statefulSetOf = (namespace: string, object: string) => read("StatefulSet", namespace, object, decodeStatefulSet);
  const podOf = (namespace: string, object: string) => read("Pod", namespace, `${object}-0`, decodePod);
  const secretOf = (namespace: string, object: string) => read("Secret", namespace, object, decodeSecret);

  /** Waits until the instance has no pod, at most `stopWithin`. */
  const gone = (namespace: string, object: string) =>
    podOf(namespace, object).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: () => Effect.fail(fail(`the pod ${namespace}/${object}-0 is still there`)) })),
      Effect.retry({ schedule: Schedule.spaced("1 second"), while: (error) => error._tag === "HostError" }),
      Effect.timeoutOrElse({ duration: stopWithin, orElse: () => Effect.fail(fail(`the pod ${namespace}/${object}-0 did not stop within ${Duration.format(stopWithin)}`)) }),
    );
  /** Scales the instance's StatefulSet to 0, if it has one, and waits until its pod is gone. */
  const stop = (namespace: string, object: string) =>
    Effect.gen(function* () {
      const current = yield* statefulSetOf(namespace, object);
      if (Option.isSome(current) && current.value.spec?.replicas !== 0) yield* kube.merge("StatefulSet", namespace, object, { spec: { replicas: 0 } });
      yield* gone(namespace, object);
    });

  /** A new key: its seed and its id (the public key), both hex, as the connector keeps it. */
  const newKey = Effect.gen(function* () {
    const pair = yield* signature.generateKeyPair(Signature.ed25519);
    const seed = yield* Signature.toBytes(pair.privateKey);
    const id = yield* Signature.toBytes(pair.publicKey);
    return { key: Hex.encode(seed), keyId: Hex.encode(id) };
  });
  /** The id of the key with this hex seed: its public key, hex; none for a seed that is no key, which is lost. */
  const keyIdOf = (seed: string) =>
    Effect.gen(function* () {
      const bytes = yield* Effect.fromResult(Hex.decode(String.trim(seed)));
      const privateKey = yield* Signature.privateKey(Signature.ed25519, bytes);
      const publicKey = yield* signature.publicKeyOf(privateKey);
      const id = yield* Signature.toBytes(publicKey);
      return Hex.encode(id);
    }).pipe(Effect.option);

  /**
   * Makes sure the instance's Secret has a key and the token it needs to join now, asking the API for one if it needs
   * it: when the token there was written. The write fails if another wrote the Secret since it was read, such as a
   * replica that held the lease before, so a voided token never comes back.
   */
  const ensureSecret = (instance: Objects.InstanceInput, wanted: { readonly enroll: boolean; readonly member: string | undefined }, enroll: Host.Enroll) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const stored = yield* secretOf(instance.namespace, instance.object);
      const current = heldIn(stored);
      const derived = current.key === undefined ? Option.none() : yield* keyIdOf(current.key);
      if (current.key !== undefined && Option.isNone(derived)) yield* Effect.logWarning(`${instance.network}/${instance.name}: its Secret holds a key that is no Ed25519 seed, lost`);
      const keyId = Option.getOrUndefined(derived);
      // A token is held only together with the key it was written with: a Secret that lost that key lost its token.
      const holdsToken = keyId !== undefined && current.tokenKeyId === keyId && current.tokenGeneration === instance.generation && current.tokenExpiresAt > now + tokenMargin;
      const decision = tokenFor({ enroll: wanted.enroll, member: wanted.member, keyId, holdsToken });
      if (decision._tag === "None" && keyId !== undefined) return current.tokenWrittenAt;
      // A Secret without a key gets one; a key the API has not bound stays (a token lets it in).
      const fresh = current.key === undefined || keyId === undefined ? yield* newKey : { key: current.key, keyId };
      let token = { token: current.token, expiresAt: current.tokenExpiresAt, generation: current.tokenGeneration, writtenAt: current.tokenWrittenAt };
      if (decision._tag !== "None") {
        const enrolled = yield* enroll(decision._tag === "Rekey" ? { rekey: decision.key } : {});
        const writtenAt = yield* Clock.currentTimeMillis;
        token = { ...enrolled, generation: instance.generation, writtenAt };
      }
      if (decision._tag === "Rekey") yield* Effect.logInfo(`${instance.network}/${instance.name}: the key ${decision.key} is lost, re-keyed`);
      const content = {
        ...fresh,
        token: token.token,
        tokenGeneration: token.generation,
        tokenExpiresAt: token.expiresAt,
        tokenWrittenAt: token.writtenAt,
        resourceVersion: current.resourceVersion,
      };
      const manifest = objects.secret(instance, content, Base64.encode);
      // A Secret that is not there is made, never applied over one another made meanwhile.
      if (current.resourceVersion === undefined) {
        const created = yield* kube.create(manifest);
        if (!created) return yield* fail(`${instance.network}/${instance.name}: its Secret was made meanwhile; reading it again`);
      } else {
        yield* kube.apply(manifest);
      }
      return token.writtenAt;
    });

  /** The claims of the instance's volumes by mount path, each made unless it is there. */
  const ensureVolumes = (network: string, namespace: string, spec: Objects.AssignedSpec) =>
    Effect.gen(function* () {
      const claims: Record<string, string> = {};
      for (const [path, volume] of Record.toEntries(spec.volumes ?? {})) {
        const hashed = yield* hash(volume.name);
        const object = Objects.volumeObject(hashed);
        // Looked up first: a create of a claim that is there still counts against the quota before the API refuses it.
        const there = yield* kube.get("PersistentVolumeClaim", namespace, object);
        if (Option.isNone(there)) yield* kube.create(objects.volumeClaim(network, namespace, object, volume));
        claims[path] = object;
      }
      return claims;
    });

  /**
   * Why the instance would not fit the network's ceiling in the cluster (`limits`) next to the servers that run there,
   * if it would not: the namespace's ResourceQuota and LimitRange would refuse its pod.
   */
  const beyondCeiling = (namespace: string, object: string, spec: Objects.AssignedSpec) =>
    Effect.gen(function* () {
      const { limits } = options;
      const sets = yield* kube.list("StatefulSet", namespace, managedSelector);
      const others = Array.filter(Array.getSomes(Array.map(sets.items, (item) => decodeStatefulSet(item))), ({ metadata, spec: set }) => metadata.name !== object && set?.replicas !== 0);
      const memory = Array.reduce(others, spec.resources.memoryMiB, (sum, { metadata }) => sum + Number.parseInt(metadata.annotations?.[annotations.memoryMiB] ?? "0", 10));
      const cpu = spec.resources.cpuMilli ?? options.cpu.requestMilli;
      if (cpu > options.cpu.limitMilli) return Option.some(`it asks for ${cpu} thousandths of a core, a server here gets at most ${options.cpu.limitMilli}`);
      if (others.length + 1 > limits.instances) return Option.some(`${others.length} of the network's servers run, its ceiling here is ${limits.instances}`);
      if ((others.length + 1) * options.cpu.limitMilli > limits.cpuMilli) {
        return Option.some(`its servers could use ${(others.length + 1) * options.cpu.limitMilli} thousandths of a core, the network's ceiling here is ${limits.cpuMilli}`);
      }
      if (memory > limits.memoryMiB) return Option.some(`its servers would use ${memory} MiB, the network's ceiling here is ${limits.memoryMiB} MiB`);
      const claims = yield* kube.list("PersistentVolumeClaim", namespace);
      const held = Array.getSomes(Array.map(claims.items, (item) => decodeClaim(item)));
      const heldMiB = Array.reduce(held, 0, (sum, claim) => sum + mebibytes(claim.spec?.resources?.requests?.storage ?? "0"));
      const names = new Set(Array.flatMapNullishOr(held, (claim) => claim.metadata.name));
      const volumes = Record.values(spec.volumes ?? {});
      const hashes = yield* Effect.forEach(volumes, (volume) => hash(volume.name), { concurrency: 1 });
      const newMiB = Array.reduce(Array.zip(volumes, hashes), 0, (sum, [volume, hashed]) => (names.has(Objects.volumeObject(hashed)) ? sum : sum + volume.sizeMiB));
      if (heldMiB + newMiB > limits.storageMiB) return Option.some(`its volumes would hold ${heldMiB + newMiB} MiB, the network's ceiling here is ${limits.storageMiB} MiB`);
      return Option.none<string>();
    });

  /** Removes the instance but its volumes, unless a newer generation of it is there; then its namespace if empty. */
  const remove = (network: string, namespace: string, object: string, instance: Host.Wanted) =>
    Effect.gen(function* () {
      const exists = yield* kube.get("Namespace", undefined, namespace);
      if (Option.isNone(exists)) return;
      // The RoleBinding is what lets the host in there.
      yield* kube.apply(objects.roleBinding(network, namespace));
      const config = yield* Effect.map(kube.get("ConfigMap", namespace, object), Option.flatMap(decodeNamed));
      const holds = Option.flatMap(config, ({ metadata }) => generationOf(metadata));
      if (Option.isSome(holds) && holds.value > instance.generation) return;
      yield* kube.remove("StatefulSet", namespace, object);
      yield* gone(namespace, object);
      yield* kube.remove("Secret", namespace, object);
      yield* kube.remove("ConfigMap", namespace, object);
      yield* Effect.gen(function* () {
        if (making.has(network)) return;
        const instances = yield* kube.list("ConfigMap", namespace, managedSelector);
        const claims = yield* kube.list("PersistentVolumeClaim", namespace);
        if (instances.items.length > 0 || claims.items.length > 0) return;
        yield* Effect.logInfo(`${network} holds nothing here any more: removing the namespace ${namespace}`);
        yield* unwatch(namespace);
        yield* kube.remove("Namespace", undefined, namespace);
      }).pipe(exclusive(network));
    });

  const reconcile = (network: string, instance: Host.Wanted, enroll: Host.Enroll) =>
    Effect.gen(function* () {
      const namespace = yield* namespaceOf(network);
      const object = yield* objectOf(instance.name);
      if (instance.desired === "Gone") return yield* remove(network, namespace, object, instance);
      return yield* ensure(network, namespace, object, instance, enroll).pipe(counted(network));
    }).pipe(
      Effect.mapError((error): Host.HostError => (error._tag === "HostError" ? error : fail(`${network}/${instance.name}: ${error.message}`))),
    );

  /** An instance that runs or is stopped, as `instance` wants it. */
  const ensure = (network: string, namespace: string, object: string, instance: Host.Wanted & { readonly desired: "Running" | "Stopped" }, enroll: Host.Enroll) =>
    Effect.gen(function* () {
      const { spec, generation, name } = instance;
      const input: Objects.InstanceInput = { network, namespace, object, name, generation, spec };
      yield* ensureNetwork(network, namespace).pipe(exclusive(network));
      const current = yield* statefulSetOf(namespace, object);
      const runs = Option.flatMap(current, ({ metadata, spec: set }) => (set?.replicas === 0 ? Option.none() : generationOf(metadata)));
      if (!Array.contains(options.versions[spec.platform], spec.version)) {
        yield* stop(namespace, object);
        return yield* observe(network, { name, generation, state: "Failed", reason: "Unsupported" });
      }
      // The server of another generation stops before anything of this one is made.
      if (Option.isSome(runs) && runs.value !== generation) yield* stop(namespace, object);
      const connectorJson = yield* encodeJson(objects.connector(network));
      yield* kube.apply(objects.configMap(input, `${connectorJson}\n`));
      if (instance.desired === "Stopped") {
        yield* stop(namespace, object);
        return yield* observe(network, { name, generation, state: "Stopped" });
      }
      // Only a server that runs needs the EULA accepted; a stopped instance does not.
      if (spec.platform === "paper" && !options.acceptEula) {
        yield* Effect.logWarning(`${network}/${name} cannot run: the Minecraft EULA is not accepted for this host's Paper servers`);
        return yield* observe(network, { name, generation, state: "Failed", reason: "EulaNotAccepted" });
      }
      const wanted = { enroll: instance.enroll, member: instance.member };
      if (Option.isSome(runs) && runs.value === generation) {
        // It runs: its pod stays as it is, unless it was made before the token it needs, which it reads at start. A
        // creation time has whole seconds: a pod of the second the token was written counts as made after it.
        const writtenAt = yield* ensureSecret(input, wanted, enroll);
        const pod = yield* podOf(namespace, object);
        if (Option.isNone(pod) || pod.value.metadata.deletionTimestamp !== undefined) return;
        const created = Date.parse(pod.value.metadata.creationTimestamp ?? "");
        if (Number.isFinite(created) && created < Math.floor(writtenAt / 1000) * 1000) {
          yield* Effect.logInfo(`${network}/${name}: a new token, so its pod starts again to read it`);
          return yield* kube.remove("Pod", namespace, `${object}-0`);
        }
        return yield* report(pod.value);
      }
      const image = yield* options.resolveImage(`${options.images}${spec.platform}:${spec.version}`).pipe(Effect.mapError((error) => fail(`${network}/${name}: ${error.message}`)));
      // What the cluster would refuse the pod for, it is refused here, rather than wait as Starting for a pod that never
      // comes; the check and the start it allows are one step of the network, so two starts never both fit.
      return yield* Effect.gen(function* () {
        const refused = yield* beyondCeiling(namespace, object, spec);
        if (Option.isSome(refused)) {
          yield* Effect.logWarning(`${network}/${name} cannot run here: ${refused.value}`);
          return yield* observe(network, { name, generation, state: "Failed", reason: "Unschedulable" });
        }
        yield* observe(network, { name, generation, state: "Starting" });
        const claims = yield* ensureVolumes(network, namespace, spec);
        yield* ensureSecret(input, wanted, enroll);
        yield* kube.apply(objects.statefulSet(input, { replicas: 1, image, claims }));
      }).pipe(exclusive(network));
    });

  /** Every instance the host holds, by its ConfigMap, which is made first and removed last. */
  const inventory = Effect.gen(function* () {
    const found = yield* namespaces;
    const lists = yield* Effect.forEach(found, (namespace) => kube.list("ConfigMap", namespace, managedSelector), { concurrency: 4 });
    return Array.flatMapNullishOr(Array.flatMap(lists, (list) => list.items), (item) =>
      Option.getOrUndefined(Option.flatMap(decodeNamed(item), ({ metadata }) => {
        const network = metadata.labels?.[labels.network];
        const name = metadata.labels?.[labels.name];
        if (network === undefined || name === undefined) return Option.none();
        return Option.map(generationOf(metadata), (generation): Host.Held => ({ network, name, generation }));
      })));
  }).pipe(Effect.mapError((error) => fail(`The host's instances could not be read: ${error.message}`)));

  return Host.make({
    capabilities: { versions: { paper: options.versions.paper, minestom: options.versions.minestom }, classes: [], memorySnapshot: false },
    reconcile,
    inventory,
    observe: Stream.fromQueue(seen),
    // Stopping a server waits for its pod to go, which may take its grace period.
    reconcileTimeout: "5 minutes",
  });
});
