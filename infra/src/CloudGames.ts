import * as Kubernetes from "@alchemy.run/kubernetes";
import { BunServices } from "@effect/platform-bun";
import { HostConfig } from "@minekube/host-kubernetes/Config";
import * as Images from "@minekube/host-kubernetes/Images";
import * as Objects from "@minekube/host-kubernetes/Objects";
import { Array, Effect, FileSystem, Hash, Path, Record, Schema } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { kubeconfig } from "./Cluster.ts";
import * as Gvisor from "./Gvisor.ts";

/** The runtime the host runs on: Bun's distroless image, by digest, with the host bundled at deploy. */
const runtime = "oven/bun:1.4.4-distroless";
/** Where the host's projected token for the Minekube API lies. */
const tokenDirectory = "/var/run/secrets/minekube/api";
/** The account the host runs as. */
export const hostAccount = "cloud-games-host";
/** The namespace a stage's host runs in. */
export const hostNamespaceOf = (stage: string) => `cloud-games-${stage}`;

/**
 * The CPU a server gets when its spec names none, and the most one server may use, in thousandths of a core. A start
 * is bound by CPU from the JVM to the first player (the server, the game's bundle, the first login's code compiled),
 * and a limit throttles it even on an idle node: Paper 26.3 says Done after 39 s at 2 cores, 30 s at 4 and 25 s
 * without a limit on the staging node, and a new server's first player is in after about 50 s at 4 cores instead of
 * 70 s at 2. The request stays small: it is what a server is sure to get when the node is busy.
 */
const cpu = { requestMilli: 100, limitMilli: 4000 };
/**
 * The sandbox every server runs in: gVisor (`src/Gvisor.ts`, the cluster stack), on staging and prod alike, as their
 * code is anyone's. The pod policy refuses a server outside it, and each network's quota has room for its overhead.
 */
const sandbox = { name: Gvisor.runtimeClass, overheadMiB: Gvisor.overheadMiB };
/**
 * The DNS servers the servers ask: Cloudflare's, on the internet. A server has no business with the cluster's names, so
 * its traffic policy lets it reach no cluster DNS; and in gVisor it reaches no Service address in this cluster, whose
 * Cilium translates those only in the kernel's connect (socket load balancing in every pod: `bpf-lb-sock-hostns-only`
 * is unset), which the sandbox's own network stack never calls.
 */
const nameservers = ["1.1.1.1", "1.0.0.1"];
/**
 * Where no server connects: the private and link-local ranges (the cluster's pods and services, the cloud's metadata
 * service and private networks among them). The nodes are no CIDR to Cilium: they are fenced by leaving them out.
 */
const privateRanges = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "0.0.0.0/8", "224.0.0.0/4", "240.0.0.0/4"];

const Versions = Schema.Array(Schema.Struct({ version: Schema.String }));
const encodeConfig = Schema.encodeEffect(Schema.fromJsonString(HostConfig, { space: 2 }));

/** The versions a runtime's images exist for, from its `versions.json`. */
const versionsOf = (app: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const file = yield* path.fromFileUrl(new URL(`../../apps/${app}/versions.json`, import.meta.url));
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file);
    const versions = yield* Schema.decodeEffect(Schema.fromJsonString(Versions))(text);
    return Array.map(versions, ({ version }) => version);
  });

/** The host's program, `packages/host-kubernetes/src/main.ts`, bundled into one file for Bun. */
const bundle = Effect.gen(function* () {
  const path = yield* Path.Path;
  const entry = yield* path.fromFileUrl(new URL("../../packages/host-kubernetes/src/main.ts", import.meta.url));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make("bun", ["build", entry, "--target", "bun", "--minify"]));
});

/**
 * Cloud Games' Kubernetes host (`packages/host-kubernetes`) for a stage, in the cluster of the stage's relay: it runs
 * the managed instances of the networks that granted it, each network in a namespace of its own.
 *
 * - The host runs in `cloud-games-<stage>` as the service account `cloud-games-host`, which the Minekube API trusts as a
 *   host (`Cluster.operators`). Its program is bundled at deploy into a ConfigMap and runs on Bun's distroless image.
 * - Its rights: namespaces (it makes one per network, `cg-<stage>-<network>`), RoleBindings and nothing else across
 *   the cluster; in each network's namespace, by a RoleBinding to `cloud-games-instances-<stage>`, what instances are
 *   made of, and PersistentVolumeClaims it can make but never delete.
 * - Two ValidatingAdmissionPolicies hold the host to that: it may make, change and delete only namespaces of its
 *   prefix and labels, Pod Security `restricted` included, bind only the instance role to itself, there, and set
 *   ResourceQuotas and LimitRanges no higher than the ceilings here; and pods in its namespaces get no host access, no
 *   token, no other node or priority, no runtime but gVisor's sandbox, no more than a server's resources, and run only
 *   its images.
 * - What the instances may reach is fenced here, not by the host: a CiliumClusterwideNetworkPolicy on its namespaces'
 *   labels lets them out to the internet, DNS by Cloudflare's servers included, and the relay's port on the nodes, and
 *   nobody in.
 * - Its servers run at a low PriorityClass that never preempts: they wait for room rather than take it from what the
 *   cluster runs besides, which preempts them when it needs theirs to be scheduled.
 * - Pods and claims are made only in a namespace whose ResourceQuota holds it to the ceilings, and only the networks
 *   it serves get a namespace.
 */
export const CloudGames = Effect.fn(function* (options: {
  readonly stage: string;
  /** The Minekube API, which the host and the instances' connectors reach. */
  readonly api: string;
  /** The iroh relays the instances' connectors pick their home relay from. */
  readonly relays: ReadonlyArray<string>;
  /** The networks to serve: those that granted the host (`mk hosts grant`). */
  readonly networks: ReadonlyArray<string>;
  /** Networks whose servers run offline, for tests with `mk client`. */
  readonly offlineNetworks: ReadonlyArray<string>;
  /** Every network's ceiling in the cluster, whatever its grant says: the node is shared. */
  readonly limits: HostConfig["limits"];
  /** The port the relay holds on the nodes, which the instances' connectors reach it at: the one port they reach there. */
  readonly relayPort: number;
}) {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });
  const namespace = hostNamespaceOf(options.stage);
  const prefix = `cg-${options.stage}-`;
  const instanceRole = `cloud-games-instances-${options.stage}`;
  const hostRole = `cloud-games-host-${options.stage}`;
  const priorityClass = `cloud-games-${options.stage}`;
  const images = "ghcr.io/minekube/minekube-";
  const user = `system:serviceaccount:${namespace}:${hostAccount}`;
  const labels = { "app.kubernetes.io/name": "cloud-games-host", "app.kubernetes.io/instance": options.stage };

  const deployed = yield* Effect.gen(function* () {
    const program = yield* bundle;
    const paper = yield* versionsOf("paper-runtime");
    const minestom = yield* versionsOf("minestom-runtime");
    const resolve = yield* Images.resolver(0);
    const image = yield* resolve(runtime);
    // The namespaces of the networks it serves, named as the host names them: the only ones it may make or change.
    const digest = yield* Digest.Digest;
    const networkNamespaces = yield* Effect.forEach(options.networks, (network) =>
      Effect.map(digest.digestHex(Digest.sha256, new TextEncoder().encode(network)), (hash) => Objects.namespaceOf({ prefix, network, hash })), { concurrency: 1 });
    return { program, versions: { paper, minestom }, image, networkNamespaces };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time build and lookup on its own: its entry point, with the Bun services, the HTTP client and the digests it runs on.
  }).pipe(Effect.provide([BunServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto]), Effect.orDie);

  const config = yield* encodeConfig({
    api: options.api,
    apiTokenFile: `${tokenDirectory}/token`,
    networks: options.networks,
    relays: options.relays,
    serviceAccount: hostAccount,
    instanceRole,
    namespacePrefix: prefix,
    images,
    versions: deployed.versions,
    // Minekube accepts the Minecraft EULA for the Paper servers it runs, as for its hub.
    acceptEula: true,
    offlineNetworks: options.offlineNetworks,
    limits: options.limits,
    cpu,
    priorityClassName: priorityClass,
    runtimeClass: sandbox,
    nameservers,
  }).pipe(Effect.orDie);

  const hostNamespace = yield* Kubernetes.Manifest("CloudGamesNamespace", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name: namespace, labels: { ...labels, "pod-security.kubernetes.io/enforce": "restricted", "pod-security.kubernetes.io/enforce-version": "latest" } },
    },
  });
  const account = yield* Kubernetes.Manifest("CloudGamesAccount", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: hostAccount, namespace: hostNamespace.name, labels } },
  });

  // What the host does across the cluster: its namespaces, and the RoleBinding that gives it the instance role in each.
  yield* Kubernetes.Manifest("CloudGamesHostRole", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRole",
      metadata: { name: hostRole, labels },
      rules: [
        // Delete takes a namespace's claims along: the host deletes one only once no claim is left in it.
        { apiGroups: [""], resources: ["namespaces"], verbs: ["get", "list", "create", "patch", "delete"] },
        // Applied, never read: a server-side apply of one that is not there creates it.
        { apiGroups: ["rbac.authorization.k8s.io"], resources: ["rolebindings"], verbs: ["create", "patch"] },
        { apiGroups: ["rbac.authorization.k8s.io"], resources: ["clusterroles"], verbs: ["bind"], resourceNames: [instanceRole] },
      ],
    },
  });
  yield* Kubernetes.Manifest("CloudGamesHostBinding", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRoleBinding",
      metadata: { name: hostRole, labels },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: hostRole },
      subjects: [{ kind: "ServiceAccount", name: hostAccount, namespace }],
    },
  });
  // What the host does in a network's namespace, where its own RoleBinding grants it, and nothing more. Volumes outlive
  // their instances: no delete of claims, which go only with the namespace once none is left. The ceiling objects are
  // applied, never removed (they go with the namespace) and held to the ceilings by the host policy below; traffic is
  // no business of the host's.
  yield* Kubernetes.Manifest("CloudGamesInstanceRole", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRole",
      metadata: { name: instanceRole, labels },
      rules: [
        { apiGroups: ["apps"], resources: ["statefulsets"], verbs: ["get", "list", "create", "patch", "delete"] },
        { apiGroups: [""], resources: ["configmaps"], verbs: ["get", "list", "create", "patch", "delete"] },
        // Read one by one, by name: never listed or watched.
        { apiGroups: [""], resources: ["secrets"], verbs: ["get", "create", "patch", "delete"] },
        { apiGroups: [""], resources: ["resourcequotas", "limitranges"], verbs: ["create", "patch"] },
        { apiGroups: [""], resources: ["persistentvolumeclaims"], verbs: ["get", "list", "create"] },
        { apiGroups: [""], resources: ["pods"], verbs: ["get", "list", "watch", "delete"] },
      ],
    },
  });
  // The lease that makes one replica of the host the one that runs instances.
  yield* Kubernetes.Manifest("CloudGamesLeaseRole", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "Role",
      metadata: { name: "cloud-games-lease", namespace: hostNamespace.name, labels },
      rules: [{ apiGroups: ["coordination.k8s.io"], resources: ["leases"], verbs: ["get", "create", "update"] }],
    },
  });
  yield* Kubernetes.Manifest("CloudGamesLeaseBinding", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: { name: "cloud-games-lease", namespace: hostNamespace.name, labels },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "cloud-games-lease" },
      subjects: [{ kind: "ServiceAccount", name: hostAccount, namespace }],
    },
  });

  // The host may touch only namespaces of its own: their name has its prefix, their labels say they are its, and Pod
  // Security stays `restricted` at the latest version. It binds only the instance role, only to itself, only in those.
  // Its ResourceQuotas and LimitRanges there hold every network to the ceilings here, unscoped.
  const label = (object: string, key: string, value: string) => `('${key}' in ${object}.metadata.labels) && ${object}.metadata.labels['${key}'] == '${value}'`;
  const ownNamespace = (object: string) =>
    `${object}.metadata.name.startsWith('${prefix}') && has(${object}.metadata.labels) && ` +
    `${label(object, "minekube.com/managed-by", "cloud-games")} && ${label(object, "minekube.com/host", namespace)}`;
  const atMost = (value: string, ceiling: string) => `quantity(${value}).compareTo(quantity('${ceiling}')) <= 0`;
  const within = (map: string, ceilings: Readonly<Record<string, string>>) =>
    Array.join(Array.map(Record.toEntries(ceilings), ([key, ceiling]) => `('${key}' in ${map} && ${atMost(`${map}['${key}']`, ceiling)})`), " && ");
  const quotaCeilings = Objects.quotaOf({ limits: options.limits, overheadMiB: sandbox.overheadMiB });
  const [containerLimits, claimLimits] = Objects.limitsOf({ limits: options.limits, cpu });
  if (containerLimits?.max === undefined || claimLimits?.max === undefined) return yield* Effect.die("the LimitRange of a network names no ceilings");
  const containerCeilings = containerLimits.max;
  const claimCeilings = claimLimits.max;
  yield* Kubernetes.Manifest("CloudGamesHostPolicy", {
    cluster,
    manifest: {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicy",
      metadata: { name: hostRole, labels },
      spec: {
        failurePolicy: "Fail",
        matchConstraints: {
          resourceRules: [
            { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE", "DELETE"], resources: ["namespaces"] },
            { apiGroups: ["rbac.authorization.k8s.io"], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["rolebindings"] },
            { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["resourcequotas", "limitranges"] },
          ],
        },
        matchConditions: [{ name: "host", expression: `request.userInfo.username == '${user}'` }],
        validations: [
          {
            expression: `request.resource.resource != 'namespaces' || ((request.operation == 'DELETE' || (${ownNamespace("object")} && ` +
              `object.metadata.name in [${Array.join(Array.map(deployed.networkNamespaces, (name) => `'${name}'`), ", ")}] && ` +
              `${label("object", "pod-security.kubernetes.io/enforce", "restricted")} && ${label("object", "pod-security.kubernetes.io/enforce-version", "latest")})) && ` +
              `(request.operation == 'CREATE' || (${ownNamespace("oldObject")})))`,
            message: `The Cloud Games host makes and changes only the namespaces of the networks it serves, ${prefix}*, with its labels and Pod Security restricted at the latest version`,
          },
          {
            expression: `request.resource.resource != 'rolebindings' || (namespaceObject != null && ${ownNamespace("namespaceObject")} && ` +
              `object.roleRef.kind == 'ClusterRole' && object.roleRef.name == '${instanceRole}' && ` +
              `has(object.subjects) && object.subjects.all(s, s.kind == 'ServiceAccount' && s.name == '${hostAccount}' && s.namespace == '${namespace}'))`,
            message: `The Cloud Games host binds only ${instanceRole}, to itself, in its own namespaces`,
          },
          {
            expression: `request.resource.resource != 'resourcequotas' || (has(object.spec.hard) && ${within("object.spec.hard", quotaCeilings)} && ` +
              "!has(object.spec.scopes) && !has(object.spec.scopeSelector))",
            message: `A network's ResourceQuota holds it to at most ${Array.join(Array.map(Record.toEntries(quotaCeilings), ([key, value]) => `${key} ${value}`), ", ")}, unscoped`,
          },
          {
            expression: `request.resource.resource != 'limitranges' || (has(object.spec.limits) && ` +
              "object.spec.limits.exists(l, l.type == 'Container') && object.spec.limits.exists(l, l.type == 'PersistentVolumeClaim') && " +
              `object.spec.limits.all(l, (l.type != 'Container' || (has(l.max) && ${within("l.max", containerCeilings)})) && ` +
              `(l.type != 'PersistentVolumeClaim' || (has(l.max) && ${within("l.max", claimCeilings)}))))`,
            message: "A network's LimitRange holds a server to at most the ceilings of this host",
          },
        ],
      },
    },
  });
  yield* Kubernetes.Manifest("CloudGamesHostPolicyBinding", {
    cluster,
    manifest: {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicyBinding",
      metadata: { name: hostRole, labels },
      spec: { policyName: hostRole, validationActions: ["Deny"] },
    },
  });
  // The servers of its namespaces: no host access, no other runtime, node, priority or account, no token for the
  // Kubernetes API, at most a server's resources, and only the images of Minekube's runtimes.
  const platforms = ["paper", "minestom"] as const;
  const runtimeImage = (container: string) => `(${Array.join(Array.map(platforms, (platform) => `${container}.image.startsWith('${images}${platform}@sha256:')`), " || ")})`;
  const podPolicy = `cloud-games-pods-${options.stage}`;
  const containers = (check: (container: string) => string) =>
    `object.spec.containers.all(c, ${check("c")}) && (!has(object.spec.initContainers) || object.spec.initContainers.all(c, ${check("c")}))`;
  // What the cluster gives every pod: the taints of a node that is not ready or unreachable, for five minutes.
  const defaultTolerations = ["node.kubernetes.io/not-ready", "node.kubernetes.io/unreachable"];
  yield* Kubernetes.Manifest("CloudGamesPodPolicy", {
    cluster,
    manifest: {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicy",
      metadata: { name: podPolicy, labels },
      spec: {
        failurePolicy: "Fail",
        matchConstraints: {
          resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["pods"] }],
          namespaceSelector: { matchLabels: { "minekube.com/managed-by": "cloud-games", "minekube.com/host": namespace } },
        },
        validations: [
          {
            expression: "!has(object.spec.hostNetwork) || !object.spec.hostNetwork",
            message: "No host network for Cloud Games servers",
          },
          {
            expression: "(!has(object.spec.hostPID) || !object.spec.hostPID) && (!has(object.spec.hostIPC) || !object.spec.hostIPC)",
            message: "No host PID or IPC for Cloud Games servers",
          },
          {
            expression: "!has(object.spec.volumes) || object.spec.volumes.all(v, !has(v.hostPath))",
            message: "No host paths for Cloud Games servers",
          },
          {
            expression: `has(object.spec.runtimeClassName) && object.spec.runtimeClassName == '${sandbox.name}'`,
            message: `Cloud Games servers run in the sandbox of the RuntimeClass ${sandbox.name}`,
          },
          {
            expression: "object.spec.containers.all(c, !has(c.securityContext) || !has(c.securityContext.privileged) || !c.securityContext.privileged) && " +
              "(!has(object.spec.initContainers) || object.spec.initContainers.all(c, !has(c.securityContext) || !has(c.securityContext.privileged) || !c.securityContext.privileged))",
            message: "No privileged Cloud Games servers",
          },
          {
            expression: `has(object.spec.priorityClassName) && object.spec.priorityClassName == '${priorityClass}'`,
            message: `Cloud Games servers run at the PriorityClass ${priorityClass}`,
          },
          {
            expression: "request.operation != 'CREATE' || !has(object.spec.nodeName) || object.spec.nodeName == ''",
            message: "Cloud Games servers are placed by the scheduler, not on a node of their choosing",
          },
          {
            expression: `!has(object.spec.tolerations) || object.spec.tolerations.all(t, has(t.key) && t.key in [${Array.join(Array.map(defaultTolerations, (key) => `'${key}'`), ", ")}] && ` +
              "has(t.effect) && t.effect == 'NoExecute')",
            message: "Cloud Games servers tolerate only what every pod does: a node that is not ready or unreachable, for a while",
          },
          {
            expression: "(!has(object.spec.serviceAccountName) || object.spec.serviceAccountName == 'default') && " +
              "has(object.spec.automountServiceAccountToken) && !object.spec.automountServiceAccountToken && " +
              "(!has(object.spec.volumes) || object.spec.volumes.all(v, !has(v.projected) || !has(v.projected.sources) || v.projected.sources.all(s, !has(s.serviceAccountToken))))",
            message: "Cloud Games servers run as the namespace's default account, with no token for the Kubernetes API",
          },
          {
            expression: containers((c) =>
              `has(${c}.resources) && has(${c}.resources.limits) && ${within(`${c}.resources.limits`, containerCeilings)} && ` +
              `has(${c}.resources.requests) && 'memory' in ${c}.resources.requests && ` +
              `quantity(${c}.resources.requests['memory']).compareTo(quantity(${c}.resources.limits['memory'])) == 0`),
            message: "Cloud Games servers are limited to at most a server's CPU, memory and scratch space, and request all the memory they may use",
          },
          {
            expression: containers(runtimeImage),
            message: `Cloud Games servers run only the images of Minekube's runtimes, by digest: ${Array.join(Array.map(platforms, (platform) => `${images}${platform}@sha256:…`), ", ")}`,
          },
        ],
      },
    },
  });
  yield* Kubernetes.Manifest("CloudGamesPodPolicyBinding", {
    cluster,
    manifest: {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicyBinding",
      metadata: { name: podPolicy, labels },
      spec: { policyName: podPolicy, validationActions: ["Deny"] },
    },
  });

  // Pods and claims only where the network's ResourceQuota is: one the host leaves out bounds nothing, so nothing runs.
  const quotaPolicy = `cloud-games-quota-${options.stage}`;
  yield* Kubernetes.Manifest("CloudGamesQuotaPolicy", {
    cluster,
    manifest: {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicy",
      metadata: { name: quotaPolicy, labels },
      spec: {
        failurePolicy: "Fail",
        paramKind: { apiVersion: "v1", kind: "ResourceQuota" },
        matchConstraints: {
          resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: ["pods", "persistentvolumeclaims"] }],
          namespaceSelector: { matchLabels: { "minekube.com/managed-by": "cloud-games", "minekube.com/host": namespace } },
        },
        validations: [
          {
            expression: `has(params.spec.hard) && ${within("params.spec.hard", quotaCeilings)} && !has(params.spec.scopes) && !has(params.spec.scopeSelector)`,
            message: "Cloud Games servers and volumes are made only in a namespace whose ResourceQuota holds it to the ceilings",
          },
        ],
      },
    },
  });
  yield* Kubernetes.Manifest("CloudGamesQuotaPolicyBinding", {
    cluster,
    manifest: {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicyBinding",
      metadata: { name: quotaPolicy, labels },
      spec: {
        policyName: quotaPolicy,
        // The network's own ResourceQuota, in the namespace of what is made; none there is a refusal.
        paramRef: { name: "cloud-games", parameterNotFoundAction: "Deny" },
        validationActions: ["Deny"],
      },
    },
  });

  // Low, and never preempting: the servers wait for room to be scheduled, and what the cluster runs besides preempts
  // them when it waits for theirs. Under memory pressure the kubelet evicts by use over requests, which a server's
  // memory never is: this orders scheduling, not eviction.
  yield* Kubernetes.Manifest("CloudGamesPriority", {
    cluster,
    manifest: {
      apiVersion: "scheduling.k8s.io/v1",
      kind: "PriorityClass",
      metadata: { name: priorityClass, labels },
      value: -1000,
      preemptionPolicy: "Never",
      globalDefault: false,
      description: "Cloud Games servers: below everything else the cluster runs, which preempts them",
    },
  });

  // Where the servers of its namespaces connect, on their namespaces' labels, which the host policy holds: the internet
  // (DNS included, `nameservers`) and the relay's port on the nodes; nothing of the cluster or the cloud besides, and
  // nobody connects to them.
  // Cilium adds up what policies allow: the host can make none, so this is all they get.
  yield* Kubernetes.Manifest("CloudGamesTraffic", {
    cluster,
    manifest: {
      apiVersion: "cilium.io/v2",
      kind: "CiliumClusterwideNetworkPolicy",
      metadata: { name: `cloud-games-${options.stage}`, labels },
      spec: {
        endpointSelector: {
          matchLabels: {
            "k8s:io.cilium.k8s.namespace.labels.minekube.com/managed-by": "cloud-games",
            "k8s:io.cilium.k8s.namespace.labels.minekube.com/host": namespace,
          },
        },
        // An empty rule: ingress is denied, and nothing is allowed.
        ingress: [{}],
        egress: [
          { toCIDRSet: [{ cidr: "0.0.0.0/0", except: privateRanges }] },
          { toEntities: ["host", "remote-node"], toPorts: [{ ports: [{ port: `${options.relayPort}`, protocol: "TCP" }] }] },
        ],
      },
    },
  });

  // Named by their content and never changed: a new program or config is a new ConfigMap, so the host's pod that
  // mounts it restarts with it and never starts on the one before, which a ConfigMap changed in place may still be
  // when the pod starts.
  const revision = (text: string) => (Hash.string(text) >>> 0).toString(16);
  const configMap = yield* Kubernetes.Manifest("CloudGamesConfig", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: `cloud-games-host-${revision(config)}`, namespace: hostNamespace.name, labels },
      immutable: true,
      data: { "config.json": `${config}\n` },
    },
  });
  const programMap = yield* Kubernetes.Manifest("CloudGamesProgram", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: `cloud-games-host-program-${revision(deployed.program)}`, namespace: hostNamespace.name, labels },
      immutable: true,
      data: { "main.js": deployed.program },
    },
  });
  const deployment = yield* Kubernetes.Manifest("CloudGamesHost", {
    cluster,
    manifest: {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "cloud-games-host", namespace: hostNamespace.name, labels },
      spec: {
        // One host runs instances at a time, by its lease; a rollout's new pod waits until the old one gave it up.
        replicas: 1,
        selector: { matchLabels: labels },
        template: {
          metadata: { labels },
          spec: {
            serviceAccountName: account.name,
            // Its token for the Kubernetes API, which it manages its namespaces with.
            automountServiceAccountToken: true,
            enableServiceLinks: false,
            terminationGracePeriodSeconds: 30,
            securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: "RuntimeDefault" } },
            containers: [
              {
                name: "host",
                image: deployed.image,
                args: ["/opt/cloud-games/main.js"],
                env: [
                  { name: "MINEKUBE_HOST_CONFIG", value: "/etc/cloud-games/config.json" },
                  { name: "POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
                  { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
                  // The Kubernetes API's certificate authority.
                  { name: "NODE_EXTRA_CA_CERTS", value: "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt" },
                ],
                volumeMounts: [
                  { name: "program", mountPath: "/opt/cloud-games", readOnly: true },
                  { name: "config", mountPath: "/etc/cloud-games", readOnly: true },
                  { name: "api-token", mountPath: tokenDirectory, readOnly: true },
                  { name: "tmp", mountPath: "/tmp" },
                ],
                resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { cpu: "500m", memory: "256Mi" } },
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              },
            ],
            volumes: [
              { name: "program", configMap: { name: programMap.name } },
              { name: "config", configMap: { name: configMap.name } },
              { name: "tmp", emptyDir: { sizeLimit: "64Mi" } },
              // The token the Minekube API trusts as this host: for the API's URL only, an hour long, renewed by the kubelet.
              { name: "api-token", projected: { sources: [{ serviceAccountToken: { path: "token", audience: options.api, expirationSeconds: 3600 } }] } },
            ],
          },
        },
      },
    },
  });
  return { namespace, image: deployed.image, deployment: deployment.name, user };
});
