import { Environment } from "@marcbachmann/cel-js";
import * as Objects from "@minekube/host-kubernetes/Objects";
import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import * as Policies from "../src/CloudGamesPolicies.ts";

/** A Kubernetes quantity, as CEL's `quantity()` reads it: compared by its value alone. */
class Quantity {
  constructor(readonly value: number) {}
}
const suffixes: Readonly<Record<string, number>> = { m: 1e-3, k: 1e3, M: 1e6, G: 1e9, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 };
const quantityOf = (text: string) => {
  const match = /^([0-9.]+)([A-Za-z]*)$/u.exec(text);
  const scale = match === null ? undefined : match[2] === "" ? 1 : suffixes[match[2] ?? ""];
  if (match === null || scale === undefined) throw new Error(`not a quantity: ${text}`);
  return new Quantity(Number(match[1]) * scale);
};

/** CEL as Kubernetes' admission evaluates it, as far as the policies use it: `quantity()` and `compareTo`. */
const cel = new Environment({ unlistedVariablesAreDyn: true, homogeneousAggregateLiterals: false })
  .registerType("Quantity", Quantity)
  .registerFunction("quantity(string): Quantity", quantityOf)
  .registerFunction({
    name: "compareTo",
    receiverType: "Quantity",
    returnType: "int",
    params: [{ name: "other", type: "Quantity" }],
    handler: (a: Quantity, b: Quantity) => BigInt(Math.sign(a.value - b.value)),
  });

const setup: Objects.Setup = {
  hostNamespace: "cloud-games-test",
  serviceAccount: "cloud-games-host",
  instanceRole: "cloud-games-instances-test",
  namespacePrefix: "cg-test-",
  api: "https://api.example.com",
  relays: ["https://relay.example.com/"],
  acceptEula: true,
  offlineNetworks: [],
  limits: { instances: 2, memoryMiB: 3072, cpuMilli: 8000, storageMiB: 10_240 },
  cpu: { requestMilli: 100, limitMilli: 4000 },
  limited: { cpuMilli: 2000, egressMbit: 10 },
  priorityClassName: "cloud-games-test",
  runtimeClass: { name: "gvisor", overheadMiB: 64 },
  nameservers: ["1.1.1.1", "1.0.0.1"],
};
const fence: Policies.Fence = {
  stage: "test",
  hostNamespace: setup.hostNamespace,
  prefix: setup.namespacePrefix,
  user: "system:serviceaccount:cloud-games-test:cloud-games-host",
  hostAccount: setup.serviceAccount,
  instanceRole: setup.instanceRole,
  priorityClass: setup.priorityClassName,
  images: "ghcr.io/minekube/minekube-",
  sandbox: { name: "gvisor", overheadMiB: 64 },
  ceiling: setup.limits,
  cpu: setup.cpu,
  limited: setup.limited,
  nameservers: ["1.1.1.1", "1.0.0.1"],
  privateRanges: ["10.0.0.0/8", "192.168.0.0/16"],
  relayPort: 443,
};

const policies = new Map(Policies.admission(fence) ?? []);
const objects = Objects.make(setup);

type Json = unknown;
const at = (value: Json, ...path: ReadonlyArray<string | number>): Json =>
  Array.reduce(path, value, (node: Json, key) => (typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined));
const validationsOf = (id: string) => {
  const validations = at(policies.get(id), "spec", "validations");
  return Array.isArray(validations) ? Array.flatMap(validations, (v) => (typeof at(v, "expression") === "string" ? [{ expression: String(at(v, "expression")), message: String(at(v, "message")) }] : [])) : [];
};

/** The messages of the policy's validations that refuse the request: none when it admits it. */
const refusals = (id: string, variables: Readonly<Record<string, Json>>) =>
  Array.flatMap(validationsOf(id), ({ expression, message }) => (cel.evaluate(expression, { namespaceObject: null, oldObject: null, params: null, ...variables }) === true ? [] : [message]));

const request = (resource: string, operation = "CREATE") => ({ resource: { resource }, operation, userInfo: { username: fence.user } });

const instance = { network: "play", namespace: "cg-test-play", object: "i-1", name: "main", generation: 1, spec: { platform: "paper", version: "26.3", resources: { memoryMiB: 1536 } } } as const;
const limits = (egress: "limited" | "open") => Objects.limitsFor({ ceiling: setup.limits, grant: { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 2048, egress }, cpu: setup.cpu, limited: setup.limited });
const namespaceOf = (egress: "limited" | "open") => objects.network("play", "cg-test-play", limits(egress))[0];
/** The pod the StatefulSet the host applies makes, as the cluster sees it. */
const podOf = (egress: "limited" | "open") => {
  const set = objects.statefulSet(instance, { replicas: 1, image: "ghcr.io/minekube/minekube-paper@sha256:abc", claims: {}, limits: limits(egress) });
  return { metadata: at(set, "spec", "template", "metadata"), spec: at(set, "spec", "template", "spec") };
};
const pods = (object: Json, namespaceObject: Json) => refusals("CloudGamesPodPolicy", { object, namespaceObject, request: request("pods") });

describe("Cloud Games' admission policies, evaluated as CEL", () => {
  test("admit a server the host makes, limited or open, each in its namespace", () => {
    expect(pods(podOf("limited"), namespaceOf("limited"))).toEqual([]);
    expect(pods(podOf("open"), namespaceOf("open"))).toEqual([]);
  });

  test("hold a server of a network whose egress is not open to the bandwidth and CPU of a limited one", () => {
    const limitedRule = `A Cloud Games server of a network whose egress is not open sends at most 10Mbit/s and uses at most 2000 thousandths of a core`;
    // An open network's server in a limited namespace: no bandwidth, 4 cores.
    expect(pods(podOf("open"), namespaceOf("limited"))).toEqual([limitedRule]);
    // A namespace without the label is limited.
    const unlabeled = { metadata: { name: "cg-test-play", labels: { "minekube.com/managed-by": "cloud-games", "minekube.com/host": "cloud-games-test" } } };
    expect(pods(podOf("open"), unlabeled)).toEqual([limitedRule]);
    expect(pods(podOf("limited"), unlabeled)).toEqual([]);
    // Another bandwidth, or none, is refused too.
    const pod = podOf("limited");
    const faster = { ...pod, metadata: { ...Object(pod.metadata), annotations: { [Objects.egressBandwidth]: "1G" } } };
    expect(pods(faster, namespaceOf("limited"))).toEqual([limitedRule]);
  });

  test("refuse what a server may not have: the host's network, another runtime, another image, a token", () => {
    const pod = podOf("limited");
    const spec = Object(pod.spec);
    const refusedWith = (change: Readonly<Record<string, Json>>) => pods({ ...pod, spec: { ...spec, ...change } }, namespaceOf("limited"));
    expect(refusedWith({ hostNetwork: true })).toEqual(["No host network for Cloud Games servers"]);
    expect(refusedWith({ runtimeClassName: "runc" })).toEqual(["Cloud Games servers run in the sandbox of the RuntimeClass gvisor"]);
    expect(refusedWith({ automountServiceAccountToken: true })).toEqual(["Cloud Games servers run as the namespace's default account, with no token for the Kubernetes API"]);
    const containers = Array.isArray(spec.containers) ? spec.containers : [];
    expect(refusedWith({ containers: Array.map(containers, (c: Json) => ({ ...Object(c), image: "docker.io/miner@sha256:abc" })) })).toEqual([
      "Cloud Games servers run only the images of Minekube's runtimes, by digest: ghcr.io/minekube/minekube-paper@sha256:…, ghcr.io/minekube/minekube-minestom@sha256:…",
    ]);
  });

  test("let the host make its namespaces, their quota and limits, and bind only its role, all as its objects are", () => {
    for (const egress of ["limited", "open"] as const) {
      const [namespace, binding, quota, limitRange] = objects.network("play", "cg-test-play", limits(egress));
      expect(refusals("CloudGamesHostNamespacesPolicy", { object: namespace, request: request("namespaces") })).toEqual([]);
      expect(refusals("CloudGamesHostNamespacesPolicy", { object: namespace, oldObject: namespace, request: request("namespaces", "UPDATE") })).toEqual([]);
      expect(refusals("CloudGamesHostRoleBindingsPolicy", { object: binding, namespaceObject: namespace, request: request("rolebindings") })).toEqual([]);
      expect(refusals("CloudGamesHostResourceQuotasPolicy", { object: quota, request: request("resourcequotas") })).toEqual([]);
      expect(refusals("CloudGamesHostLimitRangesPolicy", { object: limitRange, request: request("limitranges") })).toEqual([]);
      expect(refusals("CloudGamesQuotaPolicy", { params: quota, request: request("pods") })).toEqual([]);
    }
    // Every network at the ceiling itself, the most the host may set.
    const [, , ceilingQuota, ceilingLimits] = objects.network("play", "cg-test-play", { ...setup.limits, egress: "open", serverCpuMilli: setup.cpu.limitMilli });
    expect(refusals("CloudGamesHostResourceQuotasPolicy", { object: ceilingQuota, request: request("resourcequotas") })).toEqual([]);
    expect(refusals("CloudGamesHostLimitRangesPolicy", { object: ceilingLimits, request: request("limitranges") })).toEqual([]);
  });

  test("refuse the host a namespace not its own, a quota past the ceiling, a binding of another role", () => {
    const [namespace, binding, quota] = objects.network("play", "cg-test-play", limits("limited"));
    const metadata = Object(at(namespace, "metadata"));
    const foreign = { ...namespace, metadata: { ...metadata, name: "kube-system" } };
    expect(refusals("CloudGamesHostNamespacesPolicy", { object: foreign, request: request("namespaces") })).toHaveLength(1);
    const lax = { ...namespace, metadata: { ...metadata, labels: { ...metadata.labels, "pod-security.kubernetes.io/enforce": "privileged" } } };
    expect(refusals("CloudGamesHostNamespacesPolicy", { object: lax, request: request("namespaces") })).toHaveLength(1);
    const big = { ...quota, spec: { hard: { ...Object(at(quota, "spec", "hard")), pods: "3" } } };
    expect(refusals("CloudGamesHostResourceQuotasPolicy", { object: big, request: request("resourcequotas") })).toHaveLength(1);
    expect(refusals("CloudGamesQuotaPolicy", { params: big, request: request("pods") })).toHaveLength(1);
    const admin = { ...binding, roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "cluster-admin" } };
    expect(refusals("CloudGamesHostRoleBindingsPolicy", { object: admin, namespaceObject: namespace, request: request("rolebindings") })).toEqual([
      "The Cloud Games host binds only cloud-games-instances-test, to itself, in its own namespaces",
    ]);
  });
});

describe("Cloud Games' traffic policies", () => {
  const [limited, open] = Policies.traffic(fence);
  test("let every server out to the web's ports, DNS of its nameservers and the relay's port; an open network's anywhere", () => {
    expect(at(limited?.[1], "spec", "egress")).toEqual([
      { toCIDRSet: [{ cidr: "0.0.0.0/0", except: fence.privateRanges }], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }, { port: "80", protocol: "TCP" }] }] },
      { toCIDR: ["1.1.1.1/32", "1.0.0.1/32"], toPorts: [{ ports: [{ port: "53", protocol: "UDP" }, { port: "53", protocol: "TCP" }] }] },
      { toEntities: ["host", "remote-node"], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }] }] },
    ]);
    expect(at(open?.[1], "spec", "endpointSelector", "matchLabels", "k8s:io.cilium.k8s.namespace.labels.minekube.com/egress")).toBe("open");
    expect(at(open?.[1], "spec", "egress")).toEqual([{ toCIDRSet: [{ cidr: "0.0.0.0/0", except: fence.privateRanges }] }]);
    // Nobody connects to a server.
    expect([at(limited?.[1], "spec", "ingress"), at(open?.[1], "spec", "ingress")]).toEqual([[{}], [{}]]);
  });
});
