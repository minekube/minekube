import * as Kubernetes from "@alchemy.run/kubernetes";
import { BunServices } from "@effect/platform-bun";
import * as Images from "@minekube/host-kubernetes/Images";
import { HostConfig, statusPort } from "@minekube/host-kubernetes/Config";
import * as Minekube from "@minekube/alchemy";
import { Array, Effect, FileSystem, Hash, Path, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Policies from "./CloudGamesPolicies.ts";
import * as Cluster from "./Cluster.ts";
import { kubeconfig } from "./Cluster.ts";
import * as Gvisor from "./Gvisor.ts";

/** The runtime the host runs on: Bun's distroless image, by digest, with the host bundled at deploy. */
const runtime = "oven/bun:1.4.4-distroless";
/** Where the Secret with the host's enrollment code is mounted: the code is read only when the API takes no key of the host. */
const enrollmentDirectory = "/var/run/secrets/minekube/enrollment";
/** The Secret in the host's namespace that holds the host's own key, which it makes when it enrolls. */
const keySecret = "cloud-games-host-key";
/** How many days a network that no longer grants the host keeps its namespace and volumes, in case it grants it again. */
const revokedKeptDays = 7;
/** The account the host runs as. */
export const hostAccount = "cloud-games-host";
/** The namespace a stage's host runs in. */
export const hostNamespaceOf = (stage: string) => `cloud-games-${stage}`;
/** A stage's host as the Minekube API knows it: the id (that of the service account it ran as before it had a key of its own). */
export const hostUserOf = (stage: string) => `system:serviceaccount:${hostNamespaceOf(stage)}:${hostAccount}`;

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
    const file = yield* path.fromFileUrl(new URL(`../../apps/runtimes/${app}/versions.json`, import.meta.url));
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file);
    const versions = yield* Schema.decodeEffect(Schema.fromJsonString(Versions))(text);
    return Array.map(versions, ({ version }) => version);
  });

/** The host's program, `packages/hosts/kubernetes/src/main.ts`, bundled into one file for Bun. */
const bundle = Effect.gen(function* () {
  const path = yield* Path.Path;
  const entry = yield* path.fromFileUrl(new URL("../../packages/hosts/kubernetes/src/main.ts", import.meta.url));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make("bun", ["build", entry, "--target", "bun", "--minify"]));
});

/**
 * Cloud Games' Kubernetes host (`packages/hosts/kubernetes`) for a stage, in the cluster of the stage's relay: it runs
 * the managed instances of the networks that grant it, each network in a namespace of its own. Which networks those
 * are, and each one's limits, it learns from the Minekube API as they are granted (`mk hosts grant`): a grant needs no
 * deploy.
 *
 * - The host runs in `cloud-games-<stage>` as the service account `cloud-games-host`, which the Minekube API trusts as a
 *   host (`Cluster.operators`). Its program is bundled at deploy into a ConfigMap and runs on Bun's distroless image.
 * - Its rights: namespaces (it makes one per network, `cg-<stage>-<network>`), RoleBindings and nothing else across
 *   the cluster; in each network's namespace, by a RoleBinding to `cloud-games-instances-<stage>`, what instances are
 *   made of, and PersistentVolumeClaims it can make but never delete.
 * - Two ValidatingAdmissionPolicies hold the host to that: it may make, change and delete only namespaces of its
 *   prefix and labels, Pod Security `restricted` included, bind only the instance role to itself, there, and set
 *   ResourceQuotas and LimitRanges no higher than the ceilings here (the grant of a network may set them lower); and
 *   pods in its namespaces get no host access, no token, no other node or priority, no runtime but gVisor's sandbox,
 *   no more than a server's resources, and run only its images.
 * - What the instances may reach is fenced here, not by the host (`CloudGamesPolicies.ts`): CiliumClusterwideNetworkPolicies
 *   on its namespaces' labels let them out to the web's ports (TCP 80 and 443), DNS by Cloudflare's servers, and the
 *   relay's port on the nodes, those of a network whose grant opens its egress to any port of the internet, and nobody
 *   in. A server of a network whose egress is limited, every network's unless an admin opens it, has `limited`: less
 *   CPU, and a bandwidth Cilium's bandwidth manager holds it to, which the cluster's Cilium must have on (`bandwidthManager.enabled`;
 *   `Cluster.bandwidthManaged` says whether it is).
 * - Every network together is held to the host's `capacity`, which it says to the API with its read of its networks.
 * - Its servers run at a low PriorityClass that never preempts: they wait for room rather than take it from what the
 *   cluster runs besides, which preempts them when it needs theirs to be scheduled.
 * - Pods and claims are made only in a namespace whose ResourceQuota holds it to the ceilings. Every rule goes by a
 *   namespace's prefix and labels, never by a list of networks: each network is held to the ceilings, while how many
 *   networks the host serves is the API's grants, and its servers' low priority keeps them from taking what the
 *   cluster runs besides.
 */
export const CloudGames = Effect.fn(function* (options: {
  readonly stage: string;
  /** The Minekube API, which the host and the instances' connectors reach. */
  readonly api: string;
  /** The iroh relays the instances' connectors pick their home relay from. */
  readonly relays: ReadonlyArray<string>;
  /** Networks whose servers run offline, for tests with `mk client`. */
  readonly offlineNetworks: ReadonlyArray<string>;
  /** Every network's ceiling in the cluster, whatever its grant says, which may set it lower: the node is shared. */
  readonly limits: HostConfig["limits"];
  /** What every network's servers and volumes add up to at most: the host holds its starts to it. */
  readonly capacity: HostConfig["capacity"];
  /** What a server of a network whose egress is limited gets: its most CPU, and its egress bandwidth in Mbit/s. */
  readonly limited: HostConfig["limited"];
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
  const user = hostUserOf(options.stage);
  const labels = { "app.kubernetes.io/name": "cloud-games-host", "app.kubernetes.io/instance": options.stage };

  const deployed = yield* Effect.gen(function* () {
    const program = yield* bundle;
    const paper = yield* versionsOf("paper");
    const minestom = yield* versionsOf("minestom");
    const resolve = yield* Images.resolver(0);
    const image = yield* resolve(runtime);
    return { program, versions: { paper, minestom }, image };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time build and lookup on its own: its entry point, with the Bun services and the HTTP client it runs on.
  }).pipe(Effect.provide([BunServices.layer, FetchHttpClient.layer]), Effect.orDie);

  const config = yield* encodeConfig({
    api: options.api,
    host: user,
    keySecret,
    enrollmentFile: `${enrollmentDirectory}/code`,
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
    capacity: options.capacity,
    revokedKeptDays,
    cpu,
    limited: options.limited,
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

  // The host's key lives in a Secret of its namespace, which only it reads and writes: it makes the Secret when it enrolls.
  yield* Kubernetes.Manifest("CloudGamesKeyRole", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "Role",
      metadata: { name: "cloud-games-key", namespace: hostNamespace.name, labels },
      rules: [
        // A create cannot name its object: the host's namespace holds nothing else of anyone's.
        { apiGroups: [""], resources: ["secrets"], verbs: ["create"] },
        { apiGroups: [""], resources: ["secrets"], verbs: ["get", "patch", "update"], resourceNames: [keySecret] },
      ],
    },
  });
  yield* Kubernetes.Manifest("CloudGamesKeyBinding", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: { name: "cloud-games-key", namespace: hostNamespace.name, labels },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: "cloud-games-key" },
      subjects: [{ kind: "ServiceAccount", name: hostAccount, namespace }],
    },
  });

  // The host at the Minekube API (`Minekube.Host`): the stage's operator makes it, so it has no owner and the API's admins
  // manage it. While it has no key, the API's code to enroll with goes into a Secret the host reads; once it enrolled, the
  // Secret is empty. A key that was revoked is enrolled again by the next deploy.
  const apiHost = yield* Minekube.Host("CloudGamesApiHost", { host: user });
  const enrollment = yield* Kubernetes.Manifest("CloudGamesEnrollment", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "cloud-games-host-enrollment", namespace: hostNamespace.name, labels },
      type: "Opaque",
      stringData: { code: apiHost.enrollmentCode },
    },
  });

  // The host's admission policies and their bindings (`CloudGamesPolicies.ts`).
  const fence = {
    stage: options.stage,
    hostNamespace: namespace,
    prefix,
    user,
    hostAccount,
    instanceRole,
    priorityClass,
    images,
    sandbox,
    ceiling: options.limits,
    cpu,
    limited: options.limited,
    nameservers,
    privateRanges,
    relayPort: options.relayPort,
  } satisfies Policies.Fence;
  const policies = Policies.admission(fence);
  if (policies === undefined) return yield* Effect.die("the LimitRange of a network names no ceilings");
  // Checked by the cluster as the deploy applies them, before they go live: one that does not compile or type-check
  // fails the deploy (`Cluster.PoliciesChecked`); each says it was, which makes it wait for the check.
  const manifests = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(Array.map(policies, ([, manifest]) => manifest)).pipe(Effect.orDie);
  const checked = yield* Cluster.PoliciesChecked({ manifests });
  for (const [id, manifest] of policies) {
    yield* Kubernetes.Manifest(id, {
      cluster,
      manifest: { ...manifest, metadata: { ...manifest.metadata, annotations: { ...manifest.metadata?.annotations, "minekube.com/checked": checked } } },
    });
  }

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

  // Where the servers of its namespaces connect (`CloudGamesPolicies.ts`): a limited network to the web's ports, an
  // open one anywhere on the internet; the relay's port on the nodes; nothing of the cluster; nobody to them.
  for (const [id, manifest] of Policies.traffic(fence)) yield* Kubernetes.Manifest(id, { cluster, manifest });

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
            // Its token for the Kubernetes API, which it manages its namespaces with; the Minekube API gets its own key.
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
                  { name: "enrollment", mountPath: enrollmentDirectory, readOnly: true },
                  { name: "tmp", mountPath: "/tmp" },
                ],
                resources: { requests: { cpu: "50m", memory: "128Mi" }, limits: { cpu: "500m", memory: "256Mi" } },
                // Not ready while the API refuses its key: a rollout stops there, and kubectl shows it.
                readinessProbe: { httpGet: { path: "/readyz", port: statusPort }, periodSeconds: 10, failureThreshold: 3 },
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              },
            ],
            volumes: [
              { name: "program", configMap: { name: programMap.name } },
              { name: "config", configMap: { name: configMap.name } },
              { name: "tmp", emptyDir: { sizeLimit: "64Mi" } },
              // The code the host enrolls its key with, when the API takes none: empty once it enrolled.
              { name: "enrollment", secret: { secretName: enrollment.name } },
            ],
          },
        },
      },
    },
  });
  // The host as the API has it (its output, so what grants it comes after it exists).
  return { namespace, image: deployed.image, deployment: deployment.name, user, host: apiHost.host };
});
