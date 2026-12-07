/**
 * The Kubernetes objects of a network and of its instances, as the host applies them: pure functions of what the API
 * assigned and how the host is set up.
 *
 * - A network is a namespace, `<prefix><network>`, labeled for the host that made it and enforcing the `restricted`
 *   Pod Security Standard; the host's rights in it come from one RoleBinding to the instance role; a ResourceQuota
 *   and a LimitRange bound what it may run. What it may reach is the deploy's to fence, not the host's.
 * - An instance is `i-<16 hex of sha256(name)>`: a ConfigMap with its `connector.json`, `server.properties` and the
 *   script that puts them in place; a Secret with its key and join token; a StatefulSet of 0 or 1 replicas; and a
 *   PersistentVolumeClaim `v-<16 hex of sha256(volume)>` per volume, ReadWriteOncePod, which the host never deletes.
 */
import type { Assigned, InstancePlatform } from "@minekube/network/Instances";
import { Array, Record, String } from "effect";
import type { Manifest } from "./Kubernetes.ts";

/** The label every object of the host's carries. */
export const managedBy = { "minekube.com/managed-by": "cloud-games" } as const;
/** The labels and annotations that name what an object is of. */
export const labels = {
  host: "minekube.com/host",
  network: "minekube.com/network",
  name: "minekube.com/name",
  generation: "minekube.com/generation",
  volume: "minekube.com/volume",
} as const;
/** Annotations of the instance's Secret: whose key it holds, and the generation and end of its token. */
export const annotations = {
  keyId: "minekube.com/key-id",
  tokenGeneration: "minekube.com/token-generation",
  tokenExpiresAt: "minekube.com/token-expires-at",
  /** When the token was written, in ms: a pod made before it has not read it. */
  tokenWrittenAt: "minekube.com/token-written-at",
  /** The memory of a StatefulSet's server, which counts against the network's ceiling while it runs. */
  memoryMiB: "minekube.com/memory-mib",
} as const;

/** The longest name of a namespace, or of a label value. */
const maxName = 63;

/** An instance's spec as its host gets it. */
export type AssignedSpec = Assigned["spec"];

/** How the host is set up, as far as its objects show it. */
export interface Setup {
  /** The namespace the host runs in: its networks' namespaces carry it, so two hosts of one cluster never mix. */
  readonly hostNamespace: string;
  /** The host's service account, which each network's RoleBinding names. */
  readonly serviceAccount: string;
  /** The ClusterRole the host has in each network's namespace. */
  readonly instanceRole: string;
  /** The namespaces of networks are `<prefix><network>`. */
  readonly namespacePrefix: string;
  /** The Minekube API the instances' connectors join. */
  readonly api: string;
  /** The iroh relays the connectors pick their home relay from. */
  readonly relays: ReadonlyArray<string>;
  /** Paper's EULA, accepted by the operator for every Paper server the host runs. */
  readonly acceptEula: boolean;
  /** Networks whose servers do not check players with Mojang: for test networks only. */
  readonly offlineNetworks: ReadonlyArray<string>;
  /** What one network may hold at most in the cluster. */
  readonly limits: Limits;
  /**
   * The CPU a server gets when its spec names none, and the most one server may use, in thousandths of a core: a spec
   * that asks for more does not run here.
   */
  readonly cpu: { readonly requestMilli: number; readonly limitMilli: number };
  /** The PriorityClass of the servers: a low one, so they never keep what the cluster runs besides from being scheduled. */
  readonly priorityClassName: string;
  /** The StorageClass of the volumes; the cluster's default without one. */
  readonly storageClass?: string;
  /**
   * The RuntimeClass every server runs in, such as gVisor's sandbox, and the memory it adds to each pod (its
   * `overhead`), which the network's quota holds on top of its servers'. None runs them on the node's default runtime.
   */
  readonly runtimeClass?: RuntimeClass;
  /**
   * The DNS servers the servers ask, by address, instead of the cluster's: a server needs no cluster name, and in a
   * sandbox such as gVisor's it reaches no Service address where Cilium translates those only in the kernel's connect,
   * which the sandbox's own network stack never calls (its socket load balancing in every pod, `bpf-lb-sock-hostns-only`
   * unset, so no translation of the packets themselves).
   */
  readonly nameservers?: ReadonlyArray<string>;
}

/** A RuntimeClass and the memory it adds to a pod. */
export interface RuntimeClass {
  readonly name: string;
  readonly overheadMiB: number;
}

/** A network's ceiling: its servers, their memory and CPU together, and its volumes. */
export interface Limits {
  readonly instances: number;
  readonly memoryMiB: number;
  readonly cpuMilli: number;
  readonly storageMiB: number;
}

/**
 * A server's scratch space: the node disk its container, its logs, `/tmp` and a `/data` without a volume use. It is
 * requested at its least and limited to what all of them may hold.
 */
export const scratch = { requestMiB: 1024, limitMiB: 6144, tmpMiB: 1024, dataMiB: 4096 } as const;

/**
 * The connector's log filter in a server: its default, and its watch of the routes only on errors, since a sandbox such
 * as gVisor's has no route netlink, which it would otherwise warn of every 30 s.
 */
const connectorLog = "info,iroh=warn,noq=warn,noq_proto=warn,netwatch::netmon::linux=error";

/**
 * The hard limits of a network's ResourceQuota for `limits`: what a deploy also holds the host to. Its memory has room
 * for the overhead of every server's pod, `overheadMiB` each, which the quota counts as the pod's.
 */
export const quotaOf = ({ limits, overheadMiB }: { readonly limits: Limits; readonly overheadMiB: number }) => ({
  pods: `${limits.instances}`,
  "requests.memory": `${limits.memoryMiB + limits.instances * overheadMiB}Mi`,
  "limits.memory": `${limits.memoryMiB + limits.instances * overheadMiB}Mi`,
  "requests.cpu": `${limits.cpuMilli}m`,
  "limits.cpu": `${limits.cpuMilli}m`,
  "requests.ephemeral-storage": `${limits.instances * scratch.limitMiB}Mi`,
  "limits.ephemeral-storage": `${limits.instances * scratch.limitMiB}Mi`,
  "requests.storage": `${limits.storageMiB}Mi`,
});

/** The LimitRange limits of a network: the most one container may have, and what one gets that names none. */
export const limitsOf = (setup: { readonly limits: Limits; readonly cpu: { readonly limitMilli: number } }) => [
  {
    type: "Container",
    default: { memory: "256Mi", cpu: `${setup.cpu.limitMilli}m`, "ephemeral-storage": `${scratch.limitMiB}Mi` },
    defaultRequest: { memory: "256Mi", cpu: "50m", "ephemeral-storage": `${scratch.requestMiB}Mi` },
    max: { memory: `${setup.limits.memoryMiB}Mi`, cpu: `${setup.cpu.limitMilli}m`, "ephemeral-storage": `${scratch.limitMiB}Mi` },
  },
  { type: "PersistentVolumeClaim", max: { storage: `${setup.limits.storageMiB}Mi` } },
];

/** What the host needs to know of an instance to make its objects. */
export interface InstanceInput {
  readonly network: string;
  readonly namespace: string;
  /** `i-<hash>`. */
  readonly object: string;
  readonly name: string;
  readonly generation: number;
  readonly spec: AssignedSpec;
}

/** What an instance's Secret holds. */
export interface SecretContent {
  /** The key's 32-byte seed, hex, as the connector reads it. */
  readonly key: string;
  /** The key's id, its public key in hex. */
  readonly keyId: string;
  readonly token: string;
  readonly tokenGeneration: number;
  readonly tokenExpiresAt: number;
  readonly tokenWrittenAt: number;
  /** The Secret's resourceVersion as read: the apply fails if another wrote it since. None for a new Secret. */
  readonly resourceVersion: string | undefined;
}


/** The namespace of `network` with `prefix`; a long name is cut and keeps 8 hex of its hash, so two never meet. */
export const namespaceOf = (options: { readonly prefix: string; readonly network: string; readonly hash: string }) => {
  const name = `${options.prefix}${options.network}`;
  if (name.length <= maxName) return name;
  return `${String.slice(name, 0, maxName - 9)}-${String.slice(options.hash, 0, 8)}`;
};

/** The name of an instance's objects, from the hash of its name. */
export const instanceObject = (hash: string) => `i-${String.slice(hash, 0, 16)}`;
/** The name of a volume's PersistentVolumeClaim, from the hash of its name. */
export const volumeObject = (hash: string) => `v-${String.slice(hash, 0, 16)}`;

/** Where the runtime of each platform keeps `connector.json`, under `/data`. */
export const runtimeFolder: Record<InstancePlatform, string> = { paper: "plugins/Minekube", minestom: "minekube" };

/** Where the Secret with the key and the join token is mounted. */
export const secretFolder = "/var/run/secrets/minekube";
/** Where the ConfigMap is mounted for the init container. */
const configFolder = "/etc/minekube";

/** The hardening every container gets, as the `restricted` Pod Security Standard asks. */
const hardened = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  runAsNonRoot: true,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
} as const;

/** `key=value` lines. */
const properties = (entries: ReadonlyArray<readonly [string, string]>) => `${Array.join(Array.map(entries, ([key, value]) => `${key}=${value}`), "\n")}\n`;

/** The objects of a host set up as `setup`. */
export const make = (setup: Setup) => {
  const networkLabels = (network: string) => ({ ...managedBy, [labels.host]: setup.hostNamespace, [labels.network]: network });
  const instanceLabels = (instance: InstanceInput) => ({ ...networkLabels(instance.network), [labels.name]: instance.name, [labels.generation]: `${instance.generation}` });
  const instanceAnnotations = (instance: InstanceInput) => ({ [labels.name]: instance.name, [labels.generation]: `${instance.generation}` });

  /** The namespace of a network: labeled as the host's, enforcing the `restricted` Pod Security Standard. */
  const namespace = (network: string, name: string): Manifest => ({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name,
      labels: {
        ...networkLabels(network),
        // The cluster refuses any pod here that is not hardened: non-root, no capabilities, seccomp, no host access.
        "pod-security.kubernetes.io/enforce": "restricted",
        "pod-security.kubernetes.io/enforce-version": "latest",
      },
    },
  });

  /** A network's ceiling in the cluster: its servers, their memory, CPU and scratch space, and its volumes. */
  const quota = (metadata: Manifest["metadata"]): Manifest => ({ apiVersion: "v1", kind: "ResourceQuota", metadata, spec: { hard: quotaOf({ limits: setup.limits, overheadMiB: setup.runtimeClass?.overheadMiB ?? 0 }) } });
  /** The most one container may have: a server's memory within the network's, its CPU and scratch space. */
  const limitRange = (metadata: Manifest["metadata"]): Manifest => ({
    apiVersion: "v1",
    kind: "LimitRange",
    metadata,
    spec: { limits: limitsOf(setup) },
  });

  /** What gives the host its rights in a network's namespace: the instance role, for its service account. */
  const roleBinding = (network: string, namespace: string): Manifest => ({
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "RoleBinding",
    metadata: { name: "cloud-games-host", namespace, labels: networkLabels(network) },
    roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: setup.instanceRole },
    subjects: [{ kind: "ServiceAccount", name: setup.serviceAccount, namespace: setup.hostNamespace }],
  });

  /**
   * The objects of a network: its namespace first, the RoleBinding that gives the host its rights there next, then the
   * network's ceiling: a ResourceQuota and the LimitRange of a server. Its traffic is fenced by the deploy, in a policy
   * of the whole cluster the host can neither change nor add to.
   */
  const network = (network: string, namespaceName: string): ReadonlyArray<Manifest> => {
    const metadata = (name: string) => ({ name, namespace: namespaceName, labels: networkLabels(network) });
    return [namespace(network, namespaceName), roleBinding(network, namespaceName), quota(metadata("cloud-games")), limitRange(metadata("cloud-games"))];
  };

  /** The settings the host decides in `server.properties`; the server adds its defaults for the rest. */
  const serverProperties = (instance: InstanceInput) =>
    properties([
      // Players come through the connector, inside the process; the port answers only the pod itself.
      ["server-ip", "127.0.0.1"],
      ["server-port", "25565"],
      ["online-mode", Array.contains(setup.offlineNetworks, instance.network) ? "false" : "true"],
      // The network decides who may join; new Paper servers turn the allowlist on.
      ["white-list", "false"],
      ["enforce-whitelist", "false"],
      ["accepts-transfers", "true"],
      ["enable-rcon", "false"],
      // As on the dev server and the process host: which blocks players may change is the game's to say, the same
      // whether the server has operators or not.
      ["spawn-protection", "0"],
      ["motd", `${instance.network}/${instance.name}`],
    ]);

  /** What `connector.json` says: the relays, the API, the key and the token in the Secret's folder. */
  const connector = (network: string) => ({
    relays: setup.relays,
    directory: { api: setup.api },
    key: `${secretFolder}/instance.key`,
    join: { network, token: `${secretFolder}/join.token` },
  });

  /** The ConfigMap of an instance: what its init container puts in place on `/data` before the server starts. */
  const configMap = (instance: InstanceInput, connectorJson: string): Manifest => {
    const folder = `/data/${runtimeFolder[instance.spec.platform]}`;
    return {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: instance.object, namespace: instance.namespace, labels: instanceLabels(instance), annotations: instanceAnnotations(instance) },
      data: {
        "connector.json": connectorJson,
        "server.properties": serverProperties(instance),
        // Copied, not mounted by subPath: a mount would make the runtime's folder root's, and the server writes there.
        "prepare.sh": `set -eu\nmkdir -p ${folder}\ncp ${configFolder}/connector.json ${folder}/connector.json\ncp ${configFolder}/server.properties /data/server.properties\n`,
      },
    };
  };

  /** The Secret of an instance: its key (hex seed) and its join token, which the server reads from files. */
  const secret = (instance: InstanceInput, content: SecretContent, base64: (text: string) => string): Manifest => ({
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: {
      name: instance.object,
      namespace: instance.namespace,
      labels: instanceLabels(instance),
      annotations: {
        ...instanceAnnotations(instance),
        [annotations.keyId]: content.keyId,
        [annotations.tokenGeneration]: `${content.tokenGeneration}`,
        [annotations.tokenExpiresAt]: `${content.tokenExpiresAt}`,
        [annotations.tokenWrittenAt]: `${content.tokenWrittenAt}`,
      },
      ...(content.resourceVersion === undefined ? {} : { resourceVersion: content.resourceVersion }),
    },
    data: { "instance.key": base64(content.key), "join.token": base64(content.token) },
  });

  /** The PersistentVolumeClaim of a volume, made by the first instance that mounts it and kept after it. */
  const volumeClaim = (network: string, namespace: string, object: string, volume: { readonly name: string; readonly sizeMiB: number }): Manifest => ({
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name: object, namespace, labels: { ...networkLabels(network), [labels.volume]: volume.name }, annotations: { [labels.volume]: volume.name } },
    spec: {
      // One pod at a time: two servers never write one world, even for a moment while a generation is replaced.
      accessModes: ["ReadWriteOncePod"],
      resources: { requests: { storage: `${volume.sizeMiB}Mi` } },
      ...(setup.storageClass === undefined ? {} : { storageClassName: setup.storageClass }),
    },
  });

  /**
   * The StatefulSet of an instance: 0 or 1 replicas of `image` (by digest), the server's memory requested and limited
   * to the spec's, a minute to save its world when it stops, and no access to the cluster. `/data` is the claim of
   * the volume mounted there, else an emptyDir; each claim mounted under it follows.
   */
  const statefulSet = (instance: InstanceInput, options: { readonly replicas: 0 | 1; readonly image: string; readonly claims: Readonly<Record<string, string>> }): Manifest => {
    const { spec } = instance;
    const memory = `${spec.resources.memoryMiB}Mi`;
    // A spec that asks for more CPU than a server may use does not get here (`beyondCeiling`); clamped all the same.
    const cpuRequest = Math.min(spec.resources.cpuMilli ?? setup.cpu.requestMilli, setup.cpu.limitMilli);
    const cpuLimit = setup.cpu.limitMilli;
    const java = Array.join(["-XX:MaxRAMPercentage=75", ...(spec.platform === "paper" && setup.acceptEula ? ["-Dcom.mojang.eula.agree=true"] : [])], " ");
    const under = Array.flatMapNullishOr(Record.toEntries(options.claims), ([path, claim]) => (path === "/data" ? undefined : { path, claim }));
    const data = options.claims["/data"];
    const volumeMounts = [{ name: "data", mountPath: "/data" }, ...Array.map(under, ({ path, claim }) => ({ name: claim, mountPath: path }))];
    const podLabels = instanceLabels(instance);
    return {
      apiVersion: "apps/v1",
      kind: "StatefulSet",
      metadata: {
        name: instance.object,
        namespace: instance.namespace,
        labels: podLabels,
        annotations: { ...instanceAnnotations(instance), [annotations.memoryMiB]: `${spec.resources.memoryMiB}` },
      },
      spec: {
        replicas: options.replicas,
        serviceName: instance.object,
        selector: { matchLabels: { [labels.name]: instance.name } },
        template: {
          metadata: { labels: podLabels, annotations: instanceAnnotations(instance) },
          spec: {
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            // Low and never preempting: a game waits for room rather than take it from what the cluster runs besides.
            priorityClassName: setup.priorityClassName,
            ...(setup.runtimeClass === undefined ? {} : { runtimeClassName: setup.runtimeClass.name }),
            ...(setup.nameservers === undefined ? {} : { dnsPolicy: "None", dnsConfig: { nameservers: setup.nameservers } }),
            // Time to save the world.
            terminationGracePeriodSeconds: 60,
            securityContext: {
              runAsNonRoot: true,
              runAsUser: 1000,
              runAsGroup: 1000,
              fsGroup: 1000,
              fsGroupChangePolicy: "OnRootMismatch",
              seccompProfile: { type: "RuntimeDefault" },
            },
            initContainers: [{
              name: "prepare",
              image: options.image,
              command: ["sh", `${configFolder}/prepare.sh`],
              volumeMounts: [...volumeMounts, { name: "config", mountPath: configFolder, readOnly: true }],
              resources: { requests: { cpu: "10m", memory: "64Mi", "ephemeral-storage": "16Mi" }, limits: { cpu: "200m", memory: "64Mi", "ephemeral-storage": "64Mi" } },
              securityContext: hardened,
            }],
            containers: [{
              name: "server",
              image: options.image,
              env: [{ name: "JAVA_TOOL_OPTIONS", value: java }, { name: "MINEKUBE_CONNECTOR_LOG", value: connectorLog }],
              volumeMounts: [...volumeMounts, { name: "tmp", mountPath: "/tmp" }, { name: "secret", mountPath: secretFolder, readOnly: true }],
              resources: {
                requests: { cpu: `${cpuRequest}m`, memory, "ephemeral-storage": `${scratch.requestMiB}Mi` },
                limits: { cpu: `${cpuLimit}m`, memory, "ephemeral-storage": `${scratch.limitMiB}Mi` },
              },
              securityContext: hardened,
            }],
            volumes: [
              data === undefined ? { name: "data", emptyDir: { sizeLimit: `${scratch.dataMiB}Mi` } } : { name: "data", persistentVolumeClaim: { claimName: data } },
              ...Array.map(under, ({ claim }) => ({ name: claim, persistentVolumeClaim: { claimName: claim } })),
              { name: "tmp", emptyDir: { sizeLimit: `${scratch.tmpMiB}Mi` } },
              { name: "config", configMap: { name: instance.object } },
              // Readable by the server's group only.
              { name: "secret", secret: { secretName: instance.object, defaultMode: 0o440 } },
            ],
          },
        },
      },
    };
  };

  return { namespace, roleBinding, network, serverProperties, connector, configMap, secret, volumeClaim, statefulSet };
};
