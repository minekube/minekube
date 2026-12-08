/**
 * The Kubernetes host against a Kubernetes API server of the test's own (`FakeKubernetes.ts`): what a reconcile applies
 * and in which order, when it asks for a token or a re-key, how it stops, replaces and removes an instance, what the
 * pod watch observes, and the Lease.
 */
import type { Host } from "@minekube/host";
import type { Assigned, Grant, Observed } from "@minekube/network/Instances";
import { describe, expect, test } from "bun:test";
import { Array, Clock, Context, Effect, Exit, Fiber, Latch, Layer, Logger, Option, Queue, Redacted, Schedule, Schema, type Scope, Stream, String } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { BunSocket } from "@effect/platform-bun";
import { HostConfig } from "../src/Config.ts";
import * as Main from "../src/main.ts";
import * as Images from "../src/Images.ts";
import * as Kubernetes from "../src/Kubernetes.ts";
import * as KubernetesHost from "../src/KubernetesHost.ts";
import * as Lease from "../src/Lease.ts";
import * as Objects from "../src/Objects.ts";
import * as Pods from "../src/Pods.ts";
import { type FakeKubernetes, fakeKubernetes, field } from "./FakeKubernetes.ts";
import { fakeMinekube } from "./FakeMinekube.ts";

const setup: Objects.Setup = {
  hostNamespace: "cloud-games-test",
  serviceAccount: "cloud-games-host",
  instanceRole: "cloud-games-instances-test",
  namespacePrefix: "cg-test-",
  api: "https://api.example.com",
  relays: ["https://relay.example.com/"],
  acceptEula: true,
  offlineNetworks: [],
  limits: { memoryMiB: 4096, instances: 2, cpuMilli: 4000, storageMiB: 10_240 },
  cpu: { requestMilli: 250, limitMilli: 2000 },
  limited: { cpuMilli: 1000, egressMbit: 10 },
  priorityClassName: "cloud-games-test",
};
/** What the host holds every network together to, past any test's needs unless it says otherwise. */
const capacity = { instances: 100, memoryMiB: 1_048_576, volumeMiB: 1_048_576, free: { instances: 100, memoryMiB: 1_048_576, volumeMiB: 1_048_576 } };
/** The limits of the setup's ceiling for a network its grant opens. */
const open: Objects.Limits = { ...setup.limits, egress: "open", serverCpuMilli: 2000 };
const versions = { paper: ["26.3"], minestom: ["2026.12.05a-26.2"] };
const spec = { platform: "paper", version: "26.3", resources: { memoryMiB: 1536 }, volumes: { "/data": { name: "world", sizeMiB: 2048 } } } as const;

/** A grant above the setup's ceiling, with open egress: the ceiling holds. */
const ample: Grant = { maxRunning: 100, maxMemoryMiB: 1_048_576, maxVolumeMiB: 1_048_576, egress: "open" };
/** The networks that grant the host as the API says them: all but `revoked`, `size` of them. */
const grantsBut = (revoked: ReadonlySet<string>, size: number) => ({ size, get: (network: string) => (revoked.has(network) ? undefined : ample) });

const running = (generation: number, overrides: Partial<Assigned> = {}): Assigned => ({ name: "main", generation, spec, desired: "Running", enroll: false, ...overrides });

type Services = Kubernetes.Kubernetes | Digest.Digest | Signature.Signature | Scope.Scope | HttpClient.HttpClient;

/** The host against `fake`, with what it observed and every enrollment it asked for. */
const hostOn = (fake: FakeKubernetes, overrides: Partial<KubernetesHost.KubernetesHostOptions> = {}) =>
  Effect.gen(function* () {
    const host = yield* KubernetesHost.make({
      ...setup,
      images: "ghcr.io/minekube/minekube-",
      versions,
      resolveImage: (image) => Effect.succeed(`${String.replace(/:.*$/u, "")(image)}@sha256:abc`),
      stopWithin: "5 seconds",
      namespacesEvery: "100 millis",
      grantOf: () => Effect.succeedSome(ample),
      freeOf: () => Effect.succeed(false),
      granted: Effect.succeedSome({ size: 1, get: () => ample }),
      revokedKept: "7 days",
      capacity,
      ...overrides,
    });
    const enrollments: Array<{ readonly rekey?: string }> = [];
    let tokens = 0;
    const enroll: Host.Enroll = (options) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        enrollments.push(options ?? {});
        tokens += 1;
        return { token: `mke_token${tokens}`, expiresAt: now + 15 * 60_000 };
      });
    const observed = yield* Queue.unbounded<{ readonly network: string; readonly observed: Observed }>();
    yield* Effect.forkScoped(Stream.runForEach(host.observe, (item) => Queue.offer(observed, item)));
    const reconcile = (wanted: Host.Wanted) => host.reconcile("play", wanted, enroll);
    return { host, reconcile, enrollments, observed, fake };
  });

const run = <A, E>(effect: Effect.Effect<A, E, Services | FakeServices>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fake = yield* fakeKubernetes;
    const kube = Kubernetes.layer({ server: fake.url, token: Effect.succeed(Redacted.make("test-token")) });
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point: the API server is the test's own.
    return yield* effect.pipe(Effect.provideService(Fake, fake), Effect.provide(kube));
  }).pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    Effect.provide([FetchHttpClient.layer, Digest.layerWebCrypto, Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))]),
  ));

class Fake extends Context.Service<Fake, FakeKubernetes>()("@minekube/host-kubernetes/test/KubernetesHost.test/Fake") {}
type FakeServices = Fake;

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}
/** Until `check` holds, for at most 10 seconds. */
const eventually = (check: () => boolean, reason: string) =>
  Effect.suspend(() => (check() ? Effect.void : Effect.fail(Waiting.make({ reason })))).pipe(
    Effect.retry(Schedule.spaced("20 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
  );

const namespace = "/api/v1/namespaces/cg-test-play";
const object = Effect.map(Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode("main"))), Objects.instanceObject);
const paths = Effect.map(object, (name) => ({
  name,
  set: `/apis/apps/v1/namespaces/cg-test-play/statefulsets/${name}`,
  pod: `${namespace}/pods/${name}-0`,
  secret: `${namespace}/secrets/${name}`,
  config: `${namespace}/configmaps/${name}`,
}));
const secretText = (fake: FakeKubernetes, path: string, key: string) => {
  const value = field(fake.at(path), "data", key);
  return typeof value === "string" ? Option.getOrElse(Option.getSuccess(Base64.decodeString(value)), () => "") : "";
};
const annotation = (fake: FakeKubernetes, path: string, key: string) => field(fake.at(path), "metadata", "annotations", key);
const isRecord = (value: unknown): value is { readonly [key: string]: Schema.Json } => typeof value === "object" && value !== null && !Array.isArray(value);
const encodeOption = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encode = (value: unknown) => Option.getOrElse(encodeOption(value), () => "");
const applied = (fake: FakeKubernetes, path: string) => Array.filter(fake.log, (entry) => entry.method === "PATCH" && entry.path === path && String.includes("force=true")(entry.query));

describe("Objects", () => {
  const objects = Objects.make(setup);
  test("a network is a restricted namespace of this host, the host's RoleBinding, a quota and limits; no policy of the host's own", () => {
    const manifests = objects.network("play", "cg-test-play", open);
    expect(Array.map(manifests, (manifest) => manifest.kind)).toEqual(["Namespace", "RoleBinding", "ResourceQuota", "LimitRange"]);
    const [ns, binding, quota, limitRange] = manifests;
    expect(ns?.metadata.labels).toMatchObject({ "minekube.com/host": "cloud-games-test", "minekube.com/network": "play", "pod-security.kubernetes.io/enforce": "restricted" });
    expect(binding?.["roleRef"]).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "cloud-games-instances-test" });
    expect(binding?.["subjects"]).toEqual([{ kind: "ServiceAccount", name: "cloud-games-host", namespace: "cloud-games-test" }]);
    expect(quota?.["spec"]).toEqual({
      hard: {
        pods: "2",
        "requests.memory": "4096Mi",
        "limits.memory": "4096Mi",
        "requests.cpu": "4000m",
        "limits.cpu": "4000m",
        "requests.ephemeral-storage": "12288Mi",
        "limits.ephemeral-storage": "12288Mi",
        "requests.storage": "10240Mi",
      },
    });
    expect(encode(limitRange?.["spec"])).toContain('"max":{"memory":"4096Mi","cpu":"2000m","ephemeral-storage":"6144Mi"}');
  });

  test("a network's limits are what its grant lets it run, each at most the host's ceiling, and the CPU of that many servers", () => {
    const small = Objects.limitsFor({ ceiling: setup.limits, grant: { maxRunning: 1, maxMemoryMiB: 1024, maxVolumeMiB: 0 }, cpu: setup.cpu, limited: setup.limited });
    const large = Objects.limitsFor({ ceiling: setup.limits, grant: ample, cpu: setup.cpu, limited: setup.limited });
    expect([small, large]).toEqual([{ instances: 1, memoryMiB: 1024, cpuMilli: 1000, storageMiB: 0, egress: "limited", serverCpuMilli: 1000 }, open]);
    // A grant that lets nothing run still makes objects the cluster takes: no default above its maximum.
    const none = Objects.limitsFor({ ceiling: setup.limits, grant: { maxRunning: 0, maxMemoryMiB: 0, maxVolumeMiB: 0 }, cpu: setup.cpu, limited: setup.limited });
    const [, , quota, limitRange] = objects.network("play", "cg-test-play", none);
    expect(quota?.["spec"]).toMatchObject({ hard: { pods: "0", "requests.memory": "0Mi" } });
    expect(encode(limitRange?.["spec"])).toContain('"default":{"memory":"0Mi"');
  });

  test("servers run in the RuntimeClass of the setup, ask its DNS servers, and the quota has room for the overhead of every server's pod", () => {
    const sandboxed = Objects.make({ ...setup, runtimeClass: { name: "gvisor", overheadMiB: 64 } });
    const [, , quota, limitRange] = sandboxed.network("play", "cg-test-play", open);
    expect(field(Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Json)(quota)), "spec", "hard", "requests.memory")).toBe("4224Mi");
    expect(field(Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Json)(quota)), "spec", "hard", "limits.memory")).toBe("4224Mi");
    // A server's own memory stays within the network's: the overhead is the pod's, not its container's.
    expect(encode(limitRange?.["spec"])).toContain('"max":{"memory":"4096Mi"');
    const instance = { network: "play", namespace: "cg-test-play", object: "i-1", name: "main", generation: 1, spec };
    const pod = (made: typeof objects) => field(Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Json)(made.statefulSet(instance, { replicas: 1, image: "x", claims: {}, limits: open }))), "spec", "template", "spec");
    expect(field(pod(sandboxed), "runtimeClassName")).toBe("gvisor");
    expect(field(pod(objects), "runtimeClassName")).toBeUndefined();
    expect(field(pod(objects), "dnsPolicy")).toBeUndefined();
    const resolving = pod(Objects.make({ ...setup, nameservers: ["1.1.1.1", "1.0.0.1"] }));
    expect(field(resolving, "dnsPolicy")).toBe("None");
    expect(field(resolving, "dnsConfig")).toEqual({ nameservers: ["1.1.1.1", "1.0.0.1"] });
    // The connector logs the sandbox's missing route netlink only on errors.
    expect(encode(field(pod(sandboxed), "containers"))).toContain('{"name":"MINEKUBE_CONNECTOR_LOG","value":"info,iroh=warn,noq=warn,noq_proto=warn,netwatch::netmon::linux=error"}');
  });

  test("the largest server a free grant runs fits its network's quota with a sandbox's overhead: mk init's main", () => {
    // The free grant (infra/network.run.ts) and mk init's main (apps/cli/parts.ts), in gVisor with 64 MiB.
    const free = { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 2048 };
    const main = { ...spec, resources: { memoryMiB: 1536 }, volumes: { "/data": { name: "main", sizeMiB: 2048 } } };
    const limits = Objects.limitsFor({ ceiling: setup.limits, grant: free, cpu: setup.cpu, limited: setup.limited });
    const overheadMiB = 64;
    const hard = Objects.quotaOf({ limits, overheadMiB });
    const sandboxed = Objects.make({ ...setup, runtimeClass: { name: "gvisor", overheadMiB } });
    const set = sandboxed.statefulSet({ network: "play", namespace: "cg-test-play", object: "i-1", name: "main", generation: 1, spec: main }, { replicas: 1, image: "x", claims: { "/data": "v-1" }, limits });
    // Its container asks for and is limited to its spec's memory; the pod counts the overhead besides: 1600 MiB of 1600.
    expect(encode(set)).toContain('"memory":"1536Mi"');
    expect([hard.pods, hard["requests.memory"], hard["limits.memory"], hard["requests.storage"]]).toEqual(["1", `${1536 + overheadMiB}Mi`, `${1536 + overheadMiB}Mi`, "2048Mi"]);
  });

  test("a config names at most 3 DNS servers, each by its IPv4 or IPv6 address", () => {
    const nameservers = Schema.decodeUnknownOption(HostConfig.fields.nameservers);
    expect(Option.isSome(nameservers(["1.1.1.1", "2606:4700:4700::1111", "8.8.8.8"]))).toBe(true);
    expect(Option.isNone(nameservers(["1.1.1.1", "1.0.0.1", "8.8.8.8", "8.8.4.4"]))).toBe(true);
    expect(Option.isNone(nameservers(["one.one.one.one"]))).toBe(true);
  });

  test("a network name too long for a namespace keeps a hash of it", () => {
    const network = String.repeat(60)("a");
    const name = Objects.namespaceOf({ prefix: "cg-staging-", network, hash: "0123456789abcdef" });
    expect(name.length).toBe(63);
    expect(String.endsWith("-01234567")(name)).toBe(true);
    expect(Objects.namespaceOf({ prefix: "cg-staging-", network: "play", hash: "x" })).toBe("cg-staging-play");
  });

  test("a server is hardened, its memory is its spec's, the EULA flag only for Paper, transfers taken on both, the key and token come from its Secret", () => {
    const instance = { network: "play", namespace: "cg-test-play", object: "i-1", name: "main", generation: 3, spec };
    const set = objects.statefulSet(instance, { replicas: 1, image: "ghcr.io/minekube/minekube-paper@sha256:abc", claims: { "/data": "v-1" }, limits: open });
    const pod = field(Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Json)(set)), "spec", "template", "spec");
    expect(field(pod, "automountServiceAccountToken")).toBe(false);
    expect(field(pod, "securityContext", "seccompProfile", "type")).toBe("RuntimeDefault");
    const text = encode(pod);
    expect(text).toContain('"claimName":"v-1"');
    expect(text).toContain("-Dcom.mojang.eula.agree=true");
    expect(text).toContain('"limits":{"cpu":"2000m","memory":"1536Mi","ephemeral-storage":"6144Mi"}');
    expect(text).toContain('"requests":{"cpu":"250m","memory":"1536Mi","ephemeral-storage":"1024Mi"}');
    expect(field(pod, "priorityClassName")).toBe("cloud-games-test");
    // A spec's CPU above a server's ceiling is clamped to it, besides failing the ceiling check.
    const greedy = objects.statefulSet({ ...instance, spec: { ...spec, resources: { memoryMiB: 1024, cpuMilli: 8000 } } }, { replicas: 1, image: "x", claims: {}, limits: open });
    expect(encode(greedy)).toContain('"requests":{"cpu":"2000m"');
    expect(text).toContain('"readOnlyRootFilesystem":true');
    const minestom = objects.statefulSet({ ...instance, spec: { platform: "minestom", version: "2026.12.05a-26.2", resources: { memoryMiB: 1024 } } }, { replicas: 0, image: "x", claims: {}, limits: open });
    expect(encode(minestom)).not.toContain("eula");
    // Players the hub transfers get in: Minestom by its system property, Paper by `server.properties`.
    expect(encode(minestom)).toContain("-Dminestom.accept-transfers=true");
    expect(text).not.toContain("minestom.accept-transfers");
    expect(objects.serverProperties(instance)).toContain("accepts-transfers=true\n");
    // A spec's JVM system properties come after the host's own, on any platform.
    const tuned = objects.statefulSet({ ...instance, spec: { platform: "minestom", version: "2026.12.05a-26.2", resources: { memoryMiB: 1024 }, properties: { "minestom.entity-view-distance": "8" } } }, { replicas: 0, image: "x", claims: {}, limits: open });
    expect(encode(tuned)).toContain("-Dminestom.accept-transfers=true -Dminestom.entity-view-distance=8");
    const tunedPaper = objects.statefulSet({ ...instance, spec: { ...spec, properties: { "paper.disable-watchdog": "true" } } }, { replicas: 0, image: "x", claims: {}, limits: open });
    expect(encode(tunedPaper)).toContain("-Dcom.mojang.eula.agree=true -Dpaper.disable-watchdog=true");
    expect(encode(minestom)).toContain('"emptyDir":{"sizeLimit":"4096Mi"}');
    expect(objects.connector("play")).toEqual({ relays: ["https://relay.example.com/"], directory: { api: "https://api.example.com" }, key: "/var/run/secrets/minekube/instance.key", join: { network: "play", token: "/var/run/secrets/minekube/join.token" } });
    expect(objects.serverProperties(instance)).toContain("white-list=false\n");
    expect(objects.serverProperties(instance)).toContain("online-mode=true\n");
    expect(Objects.make({ ...setup, offlineNetworks: ["play"] }).serverProperties(instance)).toContain("online-mode=false\n");
  });
});

describe("tokenFor", () => {
  test("a token only for a key the API has not bound, or a re-key of a bound key the Secret does not hold", () => {
    expect(KubernetesHost.tokenFor({ enroll: true, member: undefined, keyId: undefined, holdsToken: false })._tag).toBe("Enroll");
    expect(KubernetesHost.tokenFor({ enroll: true, member: undefined, keyId: "a", holdsToken: true })._tag).toBe("None");
    expect(KubernetesHost.tokenFor({ enroll: false, member: "a", keyId: "a", holdsToken: false })._tag).toBe("None");
    expect(KubernetesHost.tokenFor({ enroll: false, member: "a", keyId: undefined, holdsToken: false })).toEqual({ _tag: "Rekey", key: "a" });
    expect(KubernetesHost.tokenFor({ enroll: false, member: "a", keyId: "b", holdsToken: false })).toEqual({ _tag: "Rekey", key: "a" });
    // A token the Secret holds for its key, of a re-key newer than the message that still names the lost key.
    expect(KubernetesHost.tokenFor({ enroll: false, member: "a", keyId: "b", holdsToken: true })._tag).toBe("None");
    expect(KubernetesHost.tokenFor({ enroll: false, member: undefined, keyId: undefined, holdsToken: false })._tag).toBe("None");
  });
});

describe("the Kubernetes host", () => {
  test("starts a new instance: the network's objects first, then its config, claim, Secret with a new key and an enrolled token, then one replica by digest", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, enrollments, observed } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      expect(enrollments).toEqual([{}]);
      const kinds = Array.map(Array.filter(fake.log, (entry) => entry.method === "PATCH" || entry.method === "POST"), (entry) => entry.path);
      expect(kinds[0]).toBe("/api/v1/namespaces/cg-test-play");
      expect(kinds[1]).toBe("/apis/rbac.authorization.k8s.io/v1/namespaces/cg-test-play/rolebindings/cloud-games-host");
      expect(kinds.at(-1)).toBe(at.set);
      expect(field(fake.at(at.set), "spec", "replicas")).toBe(1);
      expect(encode(fake.at(at.set))).toContain("ghcr.io/minekube/minekube-paper@sha256:abc");
      const world = yield* Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode("world")));
      expect(field(fake.at(`${namespace}/persistentvolumeclaims/${Objects.volumeObject(world)}`), "spec", "accessModes")).toEqual(["ReadWriteOncePod"]);
      expect(secretText(fake, at.secret, "join.token")).toBe("mke_token1");
      expect(secretText(fake, at.secret, "instance.key")).toMatch(/^[0-9a-f]{64}$/u);
      expect(annotation(fake, at.secret, "minekube.com/key-id")).toMatch(/^[0-9a-f]{64}$/u);
      expect(annotation(fake, at.secret, "minekube.com/token-generation")).toBe("1");
      const first = yield* Queue.take(observed);
      expect(first).toEqual({ network: "play", observed: { name: "main", generation: 1, state: "Starting" } });
    })), 20_000);

  test("runs a development instance as production does, and says once per generation that it ignores its development", () => {
    const said: Array<string> = [];
    const collect = Logger.make(({ message, logLevel }) => {
      // What a log says is the list of its parts.
      if (logLevel === "Warn" && Array.isArray(message)) said.push(...Array.filter(message, (part): part is string => typeof part === "string"));
    });
    return run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile } = yield* hostOn(fake);
      const at = yield* paths;
      const development = { ...running(1, { enroll: true }), spec: { ...spec, development: { console: true, loginServer: true } } };
      yield* reconcile(development);
      yield* reconcile(development);
      expect(Array.filter(said, String.includes("ignores development"))).toEqual(["play/main ignores development: this host is no dev host (mk dev's), so its server runs as production does"]);
      expect(encode(fake.at(at.config))).toContain("motd=play/main");
      yield* reconcile({ ...development, generation: 2 });
      expect(Array.filter(said, String.includes("ignores development"))).toHaveLength(2);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point: its logs are the test's own.
    }).pipe(Effect.provide(Logger.layer([collect]))));
  }, 20_000);

  test("leaves a running server alone, observes what its pod does, and asks no token while it holds one", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, enrollments, observed } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      fake.setStatus(at.pod, { phase: "Running", containerStatuses: [{ name: "server", state: { running: {} } }] });
      // What the watch observes, until it says Running.
      while ((yield* Queue.take(observed)).observed.state !== "Running");
      const before = applied(fake, at.set).length;
      yield* reconcile(running(1, { enroll: true }));
      expect(enrollments).toEqual([{}]);
      expect(applied(fake, at.set).length).toBe(before);
    })), 20_000);

  test("stops gracefully: no replica, waits for the pod to go, keeps the Secret and the claim; wakes with its key and no token", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, enrollments } = yield* hostOn(fake);
      const at = yield* paths;
      fake.podGrace = 300;
      yield* reconcile(running(1, { enroll: true }));
      const keyId = annotation(fake, at.secret, "minekube.com/key-id");
      yield* reconcile({ ...running(1), desired: "Stopped" });
      expect(field(fake.at(at.set), "spec", "replicas")).toBe(0);
      expect(fake.at(at.pod)).toBeUndefined();
      expect(fake.at(at.secret)).toBeDefined();
      // The key the API bound is the one in the Secret: waking needs no token.
      yield* reconcile(running(1, { member: typeof keyId === "string" ? keyId : "" }));
      expect(enrollments).toEqual([{}]);
      expect(field(fake.at(at.set), "spec", "replicas")).toBe(1);
      expect(annotation(fake, at.secret, "minekube.com/key-id")).toBe(keyId);
    })), 20_000);

  test("re-keys only a key known lost: the Secret gone, a new key, rekey of the bound key, and the running pod starts again to read it", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, enrollments } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      const keyId = annotation(fake, at.secret, "minekube.com/key-id");
      const bound = typeof keyId === "string" ? keyId : "";
      const uid = field(fake.at(at.pod), "metadata", "uid");
      yield* reconcile(running(1, { member: bound }));
      expect(enrollments).toEqual([{}]);
      // The pod has run a while; a token written now is newer than it.
      const pod = fake.at(at.pod);
      fake.put(at.pod, { ...pod, metadata: { ...(isRecord(pod?.["metadata"]) ? pod["metadata"] : {}), creationTimestamp: "2026-01-01T00:00:00Z" } });
      fake.drop(at.secret);
      yield* reconcile(running(1, { member: bound }));
      expect(enrollments).toEqual([{}, { rekey: bound }]);
      expect(annotation(fake, at.secret, "minekube.com/key-id")).not.toBe(bound);
      expect(secretText(fake, at.secret, "join.token")).toBe("mke_token2");
      yield* eventually(() => field(fake.at(at.pod), "metadata", "uid") !== uid && field(fake.at(at.pod), "metadata", "deletionTimestamp") === undefined, "a new pod");
      // The new key is bound now, and the token is held: nothing more.
      const fresh = annotation(fake, at.secret, "minekube.com/key-id");
      yield* reconcile(running(1, { member: typeof fresh === "string" ? fresh : "" }));
      expect(enrollments.length).toBe(2);
    })), 20_000);

  test("a network's quota and the check before a start follow its grant now; a network that grants nothing the host knows of starts nothing", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const granted = { current: Option.some<Grant>({ maxRunning: 1, maxMemoryMiB: 2048, maxVolumeMiB: 4096 }) };
      const { reconcile, observed } = yield* hostOn(fake, { grantOf: () => Effect.sync(() => granted.current) });
      const quota = `${namespace}/resourcequotas/cloud-games`;
      fake.podGrace = 100;
      yield* reconcile(running(1, { enroll: true }));
      const hard = (key: string) => field(fake.at(quota), "spec", "hard", key);
      expect([hard("pods"), hard("requests.memory"), hard("requests.storage")]).toEqual(["1", "2048Mi", "4096Mi"]);
      // A lower grant: the next start applies it, and a server past it fails as the cluster would refuse it.
      granted.current = Option.some({ maxRunning: 1, maxMemoryMiB: 1024, maxVolumeMiB: 4096 });
      yield* reconcile(running(2, { enroll: true }));
      let next = (yield* Queue.take(observed)).observed;
      while (next.generation !== 2 || next.state === "Stopped") next = (yield* Queue.take(observed)).observed;
      expect([next, hard("requests.memory")]).toEqual([{ name: "main", generation: 2, state: "Failed", reason: "Unschedulable" }, "1024Mi"]);
      // No grant it knows of: the reconcile fails, to be tried again, and changes nothing.
      granted.current = Option.none();
      const marker = fake.log.length;
      const exit = yield* Effect.exit(reconcile(running(3, { enroll: true })));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(Array.filter(Array.drop(fake.log, marker), (entry) => entry.method !== "GET")).toEqual([]);
    })), 20_000);

  test("serves a network once it grants the host, without a restart: its namespace, a quota from the grant, the instance it assigns", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const api = yield* fakeMinekube;
      const at = yield* paths;
      const config: HostConfig = {
        api: api.url,
        host: "cloud-games",
        keySecret: "cloud-games-host-key",
        relays: setup.relays,
        serviceAccount: setup.serviceAccount,
        instanceRole: setup.instanceRole,
        namespacePrefix: setup.namespacePrefix,
        images: "ghcr.io/minekube/minekube-",
        versions,
        acceptEula: true,
        limits: setup.limits,
        capacity,
        revokedKeptDays: 7,
        cpu: setup.cpu,
        limited: setup.limited,
        priorityClassName: setup.priorityClassName,
      };
      yield* Effect.forkScoped(Main.serve({
        config,
        hostNamespace: setup.hostNamespace,
        token: Effect.succeed(Redacted.make("host-token")),
        resolveImage: (image) => Effect.succeed(`${String.replace(/:.*$/u, "")(image)}@sha256:abc`),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the host under test, with the sockets it opens to the fake API.
      }).pipe(Effect.provide(BunSocket.layerWebSocketConstructor)));
      yield* Effect.sleep("500 millis");
      expect([fake.at(namespace), api.open.size]).toEqual([undefined, 0]);
      api.grant("play", { maxRunning: 1, maxMemoryMiB: 2048, maxVolumeMiB: 4096 }, [running(1, { enroll: true })]);
      yield* eventually(() => fake.at(at.set) !== undefined, "the grant started nothing");
      expect([api.open.has("play"), field(fake.at(`${namespace}/resourcequotas/cloud-games`), "spec", "hard", "pods")]).toEqual([true, "1"]);
      yield* eventually(() => Array.some(api.observed, ({ observed }) => observed.state === "Starting"), "the host observed no start");
    })), 20_000);

  test("a new generation stops the old pod and waits until it is gone before it applies the new one", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile } = yield* hostOn(fake);
      const at = yield* paths;
      fake.podGrace = 300;
      yield* reconcile(running(1, { enroll: true }));
      const marker = fake.log.length;
      yield* reconcile(running(2, { enroll: true, spec: { ...spec, resources: { memoryMiB: 2048 } } }));
      const after = Array.drop(fake.log, marker);
      const scaledDown = Array.findFirstIndex(after, (entry) => entry.path === at.set && entry.method === "PATCH" && field(entry.body, "spec", "replicas") === 0);
      const replaced = Array.findLastIndex(after, (entry) => entry.path === at.set && entry.method === "PATCH" && field(entry.body, "spec", "replicas") === 1);
      const podGone = Array.findFirstIndex(after, (entry) => entry.path === at.pod && entry.method === "GET");
      expect(Option.isSome(scaledDown) && Option.isSome(replaced) && Option.isSome(podGone)).toBe(true);
      expect(Option.getOrElse(scaledDown, () => 99)).toBeLessThan(Option.getOrElse(replaced, () => -1));
      expect(field(fake.at(at.set), "metadata", "labels", "minekube.com/generation")).toBe("2");
      expect(encode(fake.at(at.set))).toContain('"memory":"2048Mi"');
    })), 20_000);

  test("removes all of an instance but its claim; the namespace stays while a claim is in it, and goes without one", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      yield* reconcile({ name: "main", generation: 1, desired: "Gone" });
      expect(fake.at(at.set)).toBeUndefined();
      expect(fake.at(at.secret)).toBeUndefined();
      expect(fake.at(at.config)).toBeUndefined();
      expect(fake.at(namespace)).toBeDefined();
      // Without volumes the namespace goes with the last instance.
      yield* reconcile(running(2, { enroll: true, spec: { platform: "minestom", version: "2026.12.05a-26.2", resources: { memoryMiB: 1024 } } }));
      for (const key of Array.fromIterable(fake.objects.keys())) if (String.includes("/persistentvolumeclaims/")(key)) fake.drop(key);
      yield* reconcile({ name: "main", generation: 2, desired: "Gone" });
      expect(fake.at(namespace)).toBeUndefined();
    })), 20_000);

  test("a pod made before the token it needs starts again, also when the reconcile that wrote the token failed before", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, enrollments } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      const uid = field(fake.at(at.pod), "metadata", "uid");
      // A fresh pod, made after the token: left alone.
      yield* reconcile(running(1, { enroll: true }));
      expect(field(fake.at(at.pod), "metadata", "uid")).toBe(uid);
      // The token is newer than the pod, as when the delete of the pod failed after the token was written.
      const secret = fake.at(at.secret);
      const annotations = field(secret, "metadata", "annotations");
      fake.put(at.secret, {
        ...secret,
        metadata: { ...(isRecord(secret?.["metadata"]) ? secret["metadata"] : {}), annotations: { ...(isRecord(annotations) ? annotations : {}), "minekube.com/token-written-at": "4102444800000" } },
      });
      yield* reconcile(running(1, { enroll: true }));
      expect(enrollments.length).toBe(1);
      yield* eventually(() => field(fake.at(at.pod), "metadata", "uid") !== uid, "a new pod");
    })), 20_000);

  test("a Secret the host cannot read fails the reconcile and is never taken for lost", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, enrollments } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      const keyId = annotation(fake, at.secret, "minekube.com/key-id");
      fake.put(at.secret, { apiVersion: "v1", kind: "Secret", metadata: { name: at.name, namespace: "cg-test-play" }, data: "not a map" });
      const exit = yield* Effect.exit(reconcile(running(1, { member: typeof keyId === "string" ? keyId : "" })));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(enrollments).toEqual([{}]);
    })), 20_000);

  test("a server beyond the network's ceiling here fails Unschedulable without a pod; a claim that is there is not made again", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, observed } = yield* hostOn(fake, { limits: { memoryMiB: 2048, instances: 1, cpuMilli: 2000, storageMiB: 2048 } });
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true, spec: { ...spec, resources: { memoryMiB: 4096 } } }));
      expect((yield* Queue.take(observed)).observed).toEqual({ name: "main", generation: 1, state: "Failed", reason: "Unschedulable" });
      // More CPU than a server here may use.
      yield* reconcile(running(1, { enroll: true, spec: { ...spec, resources: { memoryMiB: 1024, cpuMilli: 2500 } } }));
      expect((yield* Queue.take(observed)).observed).toEqual({ name: "main", generation: 1, state: "Failed", reason: "Unschedulable" });
      expect(fake.at(at.set)).toBeUndefined();
      yield* reconcile(running(2, { enroll: true }));
      const claims = Array.filter(fake.log, (entry) => entry.method === "POST" && String.includes("/persistentvolumeclaims")(entry.path));
      expect(claims.length).toBe(1);
      yield* reconcile({ ...running(2), desired: "Stopped" });
      yield* reconcile(running(2));
      const again = Array.filter(fake.log, (entry) => entry.method === "POST" && String.includes("/persistentvolumeclaims")(entry.path));
      expect(again.length).toBe(1);
      // A second volume would go beyond the storage ceiling.
      const more = { ...spec, volumes: { ...spec.volumes, "/data/more": { name: "more", sizeMiB: 512 } } };
      yield* reconcile(running(3, { enroll: true, spec: more }));
      let third = (yield* Queue.take(observed)).observed;
      while (third.generation !== 3) third = (yield* Queue.take(observed)).observed;
      expect(third).toEqual({ name: "main", generation: 3, state: "Failed", reason: "Unschedulable" });
    })), 20_000);

  test("every network together stays within the host's capacity: a start past its servers, memory or volumes fails Unschedulable", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { host, reconcile, observed } = yield* hostOn(fake, { capacity: { instances: 1, memoryMiB: 2048, volumeMiB: 3072, free: { instances: 1, memoryMiB: 2048, volumeMiB: 3072 } } });
      const enroll: Host.Enroll = () => Effect.succeed({ token: "mke_x", expiresAt: 4102444800000 });
      yield* reconcile(running(1, { enroll: true }));
      expect(fake.at((yield* paths).set)).toBeDefined();
      // Another network's server: the host runs one already, all it may.
      const small = { platform: "paper", version: "26.3", resources: { memoryMiB: 256 } } as const;
      yield* host.reconcile("other", running(1, { enroll: true, spec: small }), enroll);
      let refused = yield* Queue.take(observed);
      while (refused.network !== "other") refused = yield* Queue.take(observed);
      expect(refused.observed).toEqual({ name: "main", generation: 1, state: "Failed", reason: "Unschedulable" });
      // Once the first stops, the second fits; a volume past what all of them may hold does not.
      yield* reconcile({ ...running(1), desired: "Stopped" });
      yield* host.reconcile("other", running(2, { enroll: true, spec: small }), enroll);
      expect(fake.at("/apis/apps/v1/namespaces/cg-test-other/statefulsets/" + (yield* object))).toMatchObject({ spec: { replicas: 1 } });
      yield* host.reconcile("other", { ...running(2), spec: small, desired: "Stopped" }, enroll);
      yield* host.reconcile("other", running(3, { enroll: true, spec: { ...small, volumes: { "/data": { name: "big", sizeMiB: 2048 } } } }), enroll);
      let last = yield* Queue.take(observed);
      while (last.network !== "other" || last.observed.generation !== 3) last = yield* Queue.take(observed);
      expect(last.observed).toEqual({ name: "main", generation: 3, state: "Failed", reason: "Unschedulable" });
    })), 20_000);

  test("free networks take their share of the capacity alone, so an admin's grant has room; a revoked network's volumes count against the host until they go, not against the free share", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const revoked = new Set<string>();
      const { host, observed } = yield* hostOn(fake, {
        capacity: { instances: 3, memoryMiB: 1_048_576, volumeMiB: 6144, free: { instances: 1, memoryMiB: 1_048_576, volumeMiB: 2048 } },
        freeOf: (network) => Effect.succeed(String.startsWith("free")(network) && !revoked.has(network)),
        grantOf: (network) => (revoked.has(network) ? Effect.succeedNone : Effect.succeedSome(ample)),
      });
      const enroll: Host.Enroll = () => Effect.succeed({ token: "mke_x", expiresAt: 4102444800000 });
      const small = { platform: "paper", version: "26.3", resources: { memoryMiB: 256 } } as const;
      const world = { ...small, volumes: { "/data": { name: "world", sizeMiB: 2048 } } };
      const failedIn = (network: string) =>
        Effect.gen(function* () {
          let next = yield* Queue.take(observed);
          while (next.network !== network || next.observed.state === "Starting") next = yield* Queue.take(observed);
          return next.observed.state;
        });
      const setOf = (network: string) => Effect.map(object, (name) => fake.at(`/apis/apps/v1/namespaces/cg-test-${network}/statefulsets/${name}`));
      const stop = (network: string, generation: number, spec: typeof small | typeof world) => host.reconcile(network, { ...running(generation), spec, desired: "Stopped" }, enroll);
      yield* host.reconcile("free-a", running(1, { enroll: true, spec: small }), enroll);
      const seen1 = yield* setOf("free-a");
      expect(seen1).toBeDefined();
      // A second free network: their share is one server.
      yield* host.reconcile("free-b", running(1, { enroll: true, spec: small }), enroll);
      const seen2 = yield* failedIn("free-b");
      expect(seen2).toBe("Failed");
      // An admin's network has its room all the same.
      yield* host.reconcile("paid", running(1, { enroll: true, spec: small }), enroll);
      const seen3 = yield* setOf("paid");
      expect(seen3).toBeDefined();
      yield* stop("paid", 1, small);
      yield* stop("free-a", 1, small);
      // Volumes: free-a's 2048 MiB fill the free share; free-b's find no room there.
      yield* host.reconcile("free-a", running(2, { enroll: true, spec: world }), enroll);
      yield* stop("free-a", 2, world);
      yield* host.reconcile("free-b", running(2, { enroll: true, spec: world }), enroll);
      const seen4 = yield* failedIn("free-b");
      expect(seen4).toBe("Failed");
      // free-a no longer grants the host: its volumes leave the free share, so free-b's fit, but stay on the host.
      revoked.add("free-a");
      yield* host.reconcile("free-b", running(3, { enroll: true, spec: world }), enroll);
      const seen5 = yield* setOf("free-b");
      expect(seen5).toMatchObject({ spec: { replicas: 1 } });
      yield* stop("free-b", 3, world);
      yield* host.reconcile("paid", running(2, { enroll: true, spec: world }), enroll);
      yield* stop("paid", 2, world);
      // 6144 MiB held, free-a's kept ones among them: no room for another 2048.
      yield* host.reconcile("other", running(1, { enroll: true, spec: world }), enroll);
      const seen6 = yield* failedIn("other");
      expect(seen6).toBe("Failed");
    })), 20_000);

  test("a revoked network's kept volumes hold back only a start that adds volumes, and come off the capacity the host says to the API", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const revoked = new Set<string>();
      const capacity = { instances: 3, memoryMiB: 1_048_576, volumeMiB: 4096, free: { instances: 1, memoryMiB: 1_048_576, volumeMiB: 2048 } };
      const { host, observed } = yield* hostOn(fake, {
        capacity,
        grantOf: (network) => (revoked.has(network) ? Effect.succeedNone : Effect.succeedSome(ample)),
        granted: Effect.sync(() => Option.some(grantsBut(revoked, 1))),
      });
      const enroll: Host.Enroll = () => Effect.succeed({ token: "mke_x", expiresAt: 4102444800000 });
      const small = { platform: "paper", version: "26.3", resources: { memoryMiB: 256 } } as const;
      const world = { ...small, volumes: { "/data": { name: "world", sizeMiB: 2048 } } };
      yield* host.reconcile("gone", running(1, { enroll: true, spec: world }), enroll);
      yield* host.reconcile("gone", { ...running(1, { spec: world }), desired: "Stopped" }, enroll);
      // Its volumes and more past the host's capacity, as where the API granted room they held.
      fake.put("/api/v1/namespaces/cg-test-gone/persistentvolumeclaims/old", {
        apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name: "old", namespace: "cg-test-gone" }, spec: { resources: { requests: { storage: "3Gi" } } },
      });
      revoked.add("gone");
      yield* host.keptVolumeMiB.pipe(
        Effect.filterOrFail((kept) => kept === 5120, () => Waiting.make({ reason: "the kept volumes were never counted" })),
        Effect.retry(Schedule.spaced("20 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
      );
      expect(KubernetesHost.reportedCapacity(capacity, 5120)).toEqual({ maxRunning: 2, maxMemoryMiB: 0, maxVolumeMiB: 0, freeVolumeMiB: 0 });
      expect(KubernetesHost.reportedCapacity(capacity, 1024)).toEqual({ maxRunning: 2, maxMemoryMiB: 0, maxVolumeMiB: 1024, freeVolumeMiB: 1024 });
      // A server that adds no volume starts; one that adds some finds no room.
      yield* host.reconcile("paid", running(1, { enroll: true, spec: small }), enroll);
      const set = yield* Effect.map(object, (name) => fake.at(`/apis/apps/v1/namespaces/cg-test-paid/statefulsets/${name}`));
      expect(set).toMatchObject({ spec: { replicas: 1 } });
      yield* host.reconcile("other", running(1, { enroll: true, spec: world }), enroll);
      let next = yield* Queue.take(observed);
      while (next.network !== "other" || next.observed.state === "Starting") next = yield* Queue.take(observed);
      expect(next.observed.state).toBe("Failed");
    })), 20_000);

  test("a revoked network's namespace is marked with an ISO time, kept for a while with its volumes, then removed; a grant again keeps it", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const revoked = new Set<string>();
      const count: { now: Option.Option<number> } = { now: Option.none() };
      const { host } = yield* hostOn(fake, {
        grantOf: (network) => (revoked.has(network) ? Effect.succeedNone : Effect.succeedSome(ample)),
        granted: Effect.sync(() => Option.map(count.now, (size) => grantsBut(revoked, size))),
        revokedKept: "1 second",
      });
      const enroll: Host.Enroll = () => Effect.succeed({ token: "mke_x", expiresAt: 4102444800000 });
      const world = { platform: "paper", version: "26.3", resources: { memoryMiB: 256 }, volumes: { "/data": { name: "world", sizeMiB: 512 } } } as const;
      for (const network of ["gone", "back", "kept"]) {
        yield* host.reconcile(network, running(1, { enroll: true, spec: world }), enroll);
        yield* host.reconcile(network, { name: "main", generation: 1, desired: "Gone" }, enroll);
      }
      revoked.add("gone");
      revoked.add("back");
      const revokedAt = (network: string) => field(fake.at(`/api/v1/namespaces/cg-test-${network}`), "metadata", "annotations", "minekube.com/revoked-at");
      const marked = (network: string) => revokedAt(network) !== undefined;
      // Nothing is taken for revoked before the API said which networks grant the host.
      yield* Effect.sleep("300 millis");
      expect(marked("gone")).toBe(false);
      // Two with volumes lost their grant at once: one is marked a pass, the other on a later one.
      count.now = Option.some(1);
      yield* eventually(() => marked("gone") || marked("back"), "no namespace was marked");
      expect([marked("gone"), marked("back")]).not.toEqual([true, true]);
      yield* eventually(() => marked("back"), "the second was never marked");
      const iso = revokedAt("back");
      expect(typeof iso === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(iso)).toBe(true);
      revoked.delete("back");
      yield* eventually(() => fake.at("/api/v1/namespaces/cg-test-gone") === undefined, "the revoked network's namespace stayed");
      expect([revokedAt("back"), fake.at("/api/v1/namespaces/cg-test-back") === undefined, marked("kept")]).toEqual([undefined, false, false]);
    })), 20_000);

  test("marks nothing while the API says no network grants the host and namespaces hold volumes, and deletes none whose mark is no ISO time", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const revoked = new Set<string>();
      const { host } = yield* hostOn(fake, {
        grantOf: (network) => (revoked.has(network) ? Effect.succeedNone : Effect.succeedSome(ample)),
        granted: Effect.succeedSome(grantsBut(revoked, 0)),
        revokedKept: "1 millis",
      });
      const enroll: Host.Enroll = () => Effect.succeed({ token: "mke_x", expiresAt: 4102444800000 });
      const world = { platform: "paper", version: "26.3", resources: { memoryMiB: 256 }, volumes: { "/data": { name: "world", sizeMiB: 512 } } } as const;
      for (const network of ["held", "odd"]) {
        yield* host.reconcile(network, running(1, { enroll: true, spec: world }), enroll);
        yield* host.reconcile(network, { name: "main", generation: 1, desired: "Gone" }, enroll);
      }
      // As an older host wrote it, in ms: no time this host takes.
      const odd = fake.at("/api/v1/namespaces/cg-test-odd") ?? {};
      fake.put("/api/v1/namespaces/cg-test-odd", { ...odd, metadata: { name: "cg-test-odd", labels: field(odd, "metadata", "labels") ?? {}, annotations: { "minekube.com/revoked-at": "1700000000000" } } });
      revoked.add("held");
      revoked.add("odd");
      yield* Effect.sleep("600 millis");
      expect([
        fake.at("/api/v1/namespaces/cg-test-held") !== undefined,
        field(fake.at("/api/v1/namespaces/cg-test-held"), "metadata", "annotations", "minekube.com/revoked-at"),
        fake.at("/api/v1/namespaces/cg-test-odd") !== undefined,
      ]).toEqual([true, undefined, true]);
      expect([Objects.revokedSince("1700000000000")._tag, Objects.revokedSince("2026-02-30T00:00:00Z")._tag, Objects.revokedSince(undefined)._tag]).toEqual(["Invalid", "Invalid", "None"]);
      expect(Objects.revokedSince(Objects.revokedAtOf(1_765_000_000_000))).toEqual({ _tag: "Since", at: 1_765_000_000_000 });
      expect(Objects.revokedSince("2026-12-07T13:00:00Z")).toEqual({ _tag: "Since", at: Date.UTC(2026, 11, 7, 13) });
    })), 20_000);

  test("a network's egress is its grant's: limited by default, its namespace labeled so, its servers with less CPU and a bandwidth", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const grant: { current: Grant } = { current: { maxRunning: 2, maxMemoryMiB: 4096, maxVolumeMiB: 4096 } };
      const { host, reconcile } = yield* hostOn(fake, { grantOf: () => Effect.succeedSome(grant.current) });
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      const template = () => field(fake.at(at.set), "spec", "template");
      expect(field(fake.at(namespace), "metadata", "labels", "minekube.com/egress")).toBe("limited");
      expect(field(template(), "metadata", "annotations", "kubernetes.io/egress-bandwidth")).toBe("10M");
      expect(encode(field(template(), "spec", "containers"))).toContain('"limits":{"cpu":"1000m"');
      expect(field(fake.at(`${namespace}/resourcequotas/cloud-games`), "spec", "hard", "limits.cpu")).toBe("2000m");
      // An admin opens it: its namespace and ceiling at once (`regrant`), and its running server, reconciled again as
      // a change of the grant does (`resync`), starts again with its template as the grant says now, on its image.
      grant.current = { ...grant.current, egress: "open" };
      yield* host.regrant("play");
      expect(field(fake.at(namespace), "metadata", "labels", "minekube.com/egress")).toBe("open");
      expect(field(fake.at(`${namespace}/resourcequotas/cloud-games`), "spec", "hard", "limits.cpu")).toBe("4000m");
      yield* reconcile(running(1));
      expect(field(template(), "metadata", "annotations", "kubernetes.io/egress-bandwidth")).toBeUndefined();
      expect(encode(field(template(), "spec", "containers"))).toContain('"limits":{"cpu":"2000m"');
      expect(encode(field(template(), "spec", "containers"))).toContain("ghcr.io/minekube/minekube-paper@sha256:abc");
      // And back: limited again, as the cluster may write the CPU (`2`), which is not a change.
      grant.current = { ...grant.current, egress: "limited" };
      yield* reconcile(running(1));
      expect(field(template(), "metadata", "annotations", "kubernetes.io/egress-bandwidth")).toBe("10M");
      const applies = Array.filter(fake.log, (entry) => entry.method === "PATCH" && entry.path === at.set).length;
      yield* reconcile(running(1));
      expect(Array.filter(fake.log, (entry) => entry.method === "PATCH" && entry.path === at.set).length).toBe(applies);
      expect([Objects.cpuMilliOf("2"), Objects.cpuMilliOf("1500m"), Objects.cpuMilliOf("0.5"), Objects.cpuMilliOf("x")]).toEqual([2000, 1500, 500, undefined]);
      // A network the host has no namespace for is left alone.
      yield* host.regrant("elsewhere");
      expect(fake.at("/api/v1/namespaces/cg-test-elsewhere")).toBeUndefined();
    })), 20_000);

  test("a new Secret is made with a create, and a Secret made meanwhile by another fails the reconcile", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      const secretWrites = Array.filter(fake.log, (entry) => entry.path === at.secret || entry.path === "/api/v1/namespaces/cg-test-play/secrets");
      expect(Array.map(secretWrites, (entry) => entry.method)).toEqual(["GET", "POST"]);
      // Gone and made by someone else between the host's read and its create.
      yield* reconcile({ ...running(1), desired: "Stopped" });
      fake.drop(at.secret);
      fake.failures.set(`POST ${namespace}/secrets`, 409);
      const before = fake.log.length;
      const exit = yield* Effect.exit(reconcile(running(1, { enroll: true })));
      expect(Exit.isFailure(exit)).toBe(true);
      // Created or nothing: never applied over the Secret the other made.
      const after = Array.filter(fake.log.slice(before), (entry) => entry.path === at.secret || entry.path === `${namespace}/secrets`);
      expect(Array.map(after, (entry) => entry.method)).toEqual(["GET", "POST"]);
    })), 20_000);

  test("the key's id comes from its seed: an annotation that says otherwise changes nothing, another seed is a lost key", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, enrollments } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(1, { enroll: true }));
      const keyId = annotation(fake, at.secret, "minekube.com/key-id");
      const bound = typeof keyId === "string" ? keyId : "";
      yield* reconcile({ ...running(1), desired: "Stopped" });
      const secret = fake.at(at.secret);
      const metadata = isRecord(secret?.["metadata"]) ? secret["metadata"] : {};
      const annotations = isRecord(metadata["annotations"]) ? metadata["annotations"] : {};
      fake.put(at.secret, { ...secret, metadata: { ...metadata, annotations: { ...annotations, "minekube.com/key-id": String.repeat(64)("0") } } });
      yield* reconcile(running(1, { member: bound }));
      expect(enrollments).toEqual([{}]);
      yield* reconcile({ ...running(1), desired: "Stopped" });
      const data = field(fake.at(at.secret), "data");
      fake.put(at.secret, { ...fake.at(at.secret), data: { ...(isRecord(data) ? data : {}), "instance.key": btoa(String.repeat(32)("11")) } });
      yield* reconcile(running(1, { member: bound }));
      expect(enrollments).toEqual([{}, { rekey: bound }]);
      // A message older than the re-key still names the lost key: the re-key's token is held, there is no second one.
      yield* reconcile(running(1, { member: bound }));
      expect(enrollments).toEqual([{}, { rekey: bound }]);
      // A seed that is no key is a lost key too.
      const rekeyed = annotation(fake, at.secret, "minekube.com/key-id");
      const current = typeof rekeyed === "string" ? rekeyed : "";
      expect(current).not.toBe(bound);
      yield* reconcile({ ...running(1), desired: "Stopped" });
      const held = field(fake.at(at.secret), "data");
      fake.put(at.secret, { ...fake.at(at.secret), data: { ...(isRecord(held) ? held : {}), "instance.key": btoa("not a seed") } });
      yield* reconcile(running(1, { member: current }));
      expect(enrollments).toEqual([{}, { rekey: bound }, { rekey: current }]);
    })), 20_000);

  test("two instances of one network that start at once never both pass its ceiling", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      // Both reach the ceiling check together: neither resolves its image before the other asked for its own.
      const together = yield* Latch.make(false);
      let asked = 0;
      const resolveImage = (image: string) =>
        Effect.gen(function* () {
          asked += 1;
          if (asked === 2) yield* together.open;
          yield* together.await;
          return `${String.replace(/:.*$/u, "")(image)}@sha256:abc`;
        });
      const { host, enrollments } = yield* hostOn(fake, { limits: { memoryMiB: 4096, instances: 1, cpuMilli: 4000, storageMiB: 10_240 }, resolveImage });
      const enroll: Host.Enroll = () => Effect.succeed({ token: "mke_x", expiresAt: 4102444800000 });
      const both = yield* Effect.forEach(["a", "b"], (name) => host.reconcile("play", running(1, { name, enroll: true, spec: { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } } }), enroll), { concurrency: 2 });
      expect(both.length).toBe(2);
      const sets = Array.filter(Array.fromIterable(fake.objects.keys()), (key) => String.includes("/statefulsets/")(key));
      expect(sets.length).toBe(1);
      expect(enrollments.length).toBe(0);
    })), 20_000);

  test("the namespace stays while another instance of the network is being made, though it has no ConfigMap yet", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile } = yield* hostOn(fake);
      // No volumes: nothing but the instances keeps the namespace.
      const bare = { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } } as const;
      yield* reconcile(running(1, { enroll: true, spec: bare }));
      // other's reconcile has made sure of the network and waits on its StatefulSet, before its ConfigMap.
      const other = yield* Effect.map(Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode("other"))), Objects.instanceObject);
      fake.hang.add(`GET /apis/apps/v1/namespaces/cg-test-play/statefulsets/${other}`);
      const making = yield* Effect.forkScoped(reconcile(running(1, { name: "other", enroll: true, spec: bare })));
      yield* eventually(() => Array.some(fake.log, (entry) => entry.path === `/apis/apps/v1/namespaces/cg-test-play/statefulsets/${other}`), "other never got to its StatefulSet");
      yield* reconcile({ name: "main", generation: 1, desired: "Gone" });
      expect(fake.at("/api/v1/namespaces/cg-test-play")).toBeDefined();
      yield* Fiber.interrupt(making);
    })), 20_000);

  test("a removal of an older generation leaves the newer one there", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile } = yield* hostOn(fake);
      const at = yield* paths;
      yield* reconcile(running(3, { enroll: true }));
      yield* reconcile({ name: "main", generation: 2, desired: "Gone" });
      expect(fake.at(at.set)).toBeDefined();
    })), 20_000);

  test("fails what it cannot run: a version it does not serve, Paper without the EULA", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, observed } = yield* hostOn(fake, { acceptEula: false });
      yield* reconcile(running(1, { enroll: true, spec: { ...spec, version: "1.8.8" } }));
      expect((yield* Queue.take(observed)).observed).toEqual({ name: "main", generation: 1, state: "Failed", reason: "Unsupported" });
      yield* reconcile(running(2, { enroll: true }));
      expect((yield* Queue.take(observed)).observed).toEqual({ name: "main", generation: 2, state: "Failed", reason: "EulaNotAccepted" });
    })), 20_000);

  test("holds its instances by their ConfigMaps, in its own namespaces only", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile, host } = yield* hostOn(fake);
      yield* reconcile(running(4, { enroll: true }));
      fake.put("/api/v1/namespaces/other", { apiVersion: "v1", kind: "Namespace", metadata: { name: "other", labels: { "minekube.com/host": "someone-else" } } });
      const held = yield* host.inventory;
      expect(held).toEqual([{ network: "play", name: "main", generation: 4 }]);
    })), 20_000);

  test("a failing API makes the reconcile fail, to be tried again", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const { reconcile } = yield* hostOn(fake);
      fake.failures.set("/apis/apps/v1", 500);
      const exit = yield* Effect.exit(reconcile(running(1, { enroll: true })));
      expect(Exit.isFailure(exit)).toBe(true);
      yield* reconcile(running(1, { enroll: true }));
    })), 20_000);
});

describe("Pods", () => {
  const pod = (status: Pods.Pod["status"], extra: Partial<Pods.Pod["metadata"]> = {}): Pods.Pod => ({
    metadata: { name: "i-1-0", labels: { "minekube.com/network": "play", "minekube.com/name": "main", "minekube.com/generation": "2" }, ...extra },
    ...(status === undefined ? {} : { status }),
  });
  const state = (value: Pods.Pod) => Option.map(Pods.observationAt(Date.parse("2026-12-07T00:10:00Z"))(value), ({ observed }) => [observed.state, observed.reason]);
  test("maps what a pod does to what the API hears", () => {
    expect(state(pod({ phase: "Pending" }))).toEqual(Option.some(["Starting", undefined]));
    expect(state(pod({ phase: "Running", containerStatuses: [{ name: "server", state: { running: {} } }] }))).toEqual(Option.some(["Running", undefined]));
    expect(state(pod({ phase: "Running", containerStatuses: [{ name: "server", state: { waiting: { reason: "CrashLoopBackOff" } } }] }))).toEqual(Option.some(["Failed", "CrashLoop"]));
    expect(state(pod({ phase: "Pending", initContainerStatuses: [{ name: "prepare", state: { waiting: { reason: "ImagePullBackOff" } } }] }))).toEqual(Option.some(["Failed", "Unsupported"]));
    expect(state(pod({ phase: "Pending", containerStatuses: [{ name: "server", state: { waiting: { reason: "CreateContainerConfigError" } } }] }))).toEqual(Option.some(["Failed", "CrashLoop"]));
    expect(state(pod({ phase: "Pending", containerStatuses: [{ name: "server", state: { waiting: { reason: "CreateContainerError" } } }] }))).toEqual(Option.some(["Failed", "CrashLoop"]));
    expect(state(pod({ phase: "Failed", reason: "Evicted" }))).toEqual(Option.some(["Failed", "Unschedulable"]));
    const unscheduled = (since: string) => pod({ phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", lastTransitionTime: since }] });
    expect(state(unscheduled("2026-12-07T00:09:00Z"))).toEqual(Option.some(["Starting", undefined]));
    expect(state(unscheduled("2026-12-07T00:07:00Z"))).toEqual(Option.some(["Failed", "Unschedulable"]));
    expect(state(pod({ phase: "Running" }, { deletionTimestamp: "2026-12-07T00:00:00Z" }))).toEqual(Option.none());
    expect(state({ metadata: { name: "x" } })).toEqual(Option.none());
  });
});

describe("Images", () => {
  test("reads a reference and a registry's challenge", () => {
    expect(Images.parse("ghcr.io/minekube/minekube-paper:26.3")).toEqual(Option.some({ registry: "ghcr.io", repository: "minekube/minekube-paper", tag: "26.3", name: "ghcr.io/minekube/minekube-paper" }));
    expect(Images.parse("oven/bun:1.4.4-distroless")).toEqual(Option.some({ registry: "registry-1.docker.io", repository: "oven/bun", tag: "1.4.4-distroless", name: "oven/bun" }));
    expect(Images.parse("localhost:5000/x")).toEqual(Option.none());
    const parameters = Images.challenge('Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:minekube/minekube-paper:pull"');
    expect(parameters.get("realm")).toBe("https://ghcr.io/token");
    expect(parameters.get("scope")).toBe("repository:minekube/minekube-paper:pull");
  });
});

describe("Lease", () => {
  const options = { namespace: "cloud-games-test", name: "cloud-games-host", duration: "1 second", renewEvery: "200 millis", retryEvery: "100 millis" } as const;
  test("one holder at a time; the next takes over once the first gave it up, or once it expired", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const first = yield* Effect.forkScoped(Effect.never.pipe(Lease.whileLeading({ ...options, identity: "a" })));
      const path = "/apis/coordination.k8s.io/v1/namespaces/cloud-games-test/leases/cloud-games-host";
      yield* eventually(() => field(fake.at(path), "spec", "holderIdentity") === "a", "a holds the lease");
      const second = yield* Effect.forkScoped(Effect.succeed("b ran").pipe(Lease.whileLeading({ ...options, identity: "b" })));
      yield* Effect.sleep("600 millis");
      expect(field(fake.at(path), "spec", "holderIdentity")).toBe("a");
      yield* Fiber.interrupt(first);
      const ran = yield* Fiber.join(second);
      expect(ran).toBe("b ran");
      // b gave it up when it was done; c takes it from a holder that stopped renewing.
      fake.put(path, { apiVersion: "coordination.k8s.io/v1", kind: "Lease", metadata: { name: "cloud-games-host", namespace: "cloud-games-test" }, spec: { holderIdentity: "gone", leaseDurationSeconds: 1 } });
      const took = yield* Effect.succeed("c ran").pipe(Lease.whileLeading({ ...options, identity: "c" }));
      expect(took).toBe("c ran");
    })), 20_000);

  test("a holder whose renewals hang stops what it runs half a duration after its last renewal", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const path = "/apis/coordination.k8s.io/v1/namespaces/cloud-games-test/leases/cloud-games-host";
      const holder = yield* Effect.forkScoped(Effect.never.pipe(Lease.whileLeading({ ...options, identity: "a" })));
      yield* eventually(() => field(fake.at(path), "spec", "holderIdentity") === "a", "a holds the lease");
      const hungAt = yield* Clock.currentTimeMillis;
      fake.hang.add(`PUT ${path}`);
      fake.hang.add(`GET ${path}`);
      const exit = yield* Fiber.await(holder);
      const stoppedAt = yield* Clock.currentTimeMillis;
      expect(Exit.isFailure(exit)).toBe(true);
      // Renewed at most `renewEvery` before the hang; stopped within half the 1 s duration of that.
      expect(stoppedAt - hungAt).toBeLessThan(800);
    })), 20_000);

  test("a holder whose lease another took stops what it runs", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const path = "/apis/coordination.k8s.io/v1/namespaces/cloud-games-test/leases/cloud-games-host";
      const holder = yield* Effect.forkScoped(Effect.never.pipe(Lease.whileLeading({ ...options, identity: "a" })));
      yield* eventually(() => field(fake.at(path), "spec", "holderIdentity") === "a", "a holds the lease");
      fake.put(path, { apiVersion: "coordination.k8s.io/v1", kind: "Lease", metadata: { name: "cloud-games-host", namespace: "cloud-games-test" }, spec: { holderIdentity: "thief", leaseDurationSeconds: 1 } });
      const exit = yield* Fiber.await(holder);
      expect(Exit.isFailure(exit)).toBe(true);
    })), 20_000);
});
