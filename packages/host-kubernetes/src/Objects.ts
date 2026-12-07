/**
 * The Kubernetes objects of a network and of its instances, as the host applies them: pure functions of what the API
 * assigned and how the host is set up.
 *
 * - A network is a namespace, `<prefix><network>`, labeled for the host that made it and enforcing the `restricted`
 *   Pod Security Standard; the host's rights in it come from one RoleBinding to the instance role; a ResourceQuota
 *   and a LimitRange bound what it may run; a NetworkPolicy denies all ingress and lets it reach only DNS and the
 *   internet, no address of the cluster or of a private network. Where the cluster's CNI is Cilium, which leaves
 *   the nodes out of CIDR rules, a CiliumNetworkPolicy lets it reach the ports of the nodes a relay listens on.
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
  /** What one network may hold at most: memory of all its servers, servers, and storage of its volumes. */
  readonly limits: { readonly memoryMiB: number; readonly instances: number; readonly storageMiB: number };
  /** The CPU a server gets when its spec names none, and the most it may use, in thousandths of a core. */
  readonly cpu: { readonly requestMilli: number; readonly limitMilli: number };
  /** The StorageClass of the volumes; the cluster's default without one. */
  readonly storageClass?: string;
  /** Where the instances may connect besides DNS: the internet, without these ranges, and these ports of the nodes. */
  readonly egress: {
    readonly except: ReadonlyArray<string>;
    readonly nodePorts: ReadonlyArray<{ readonly port: number; readonly protocol: "TCP" | "UDP" }>;
  };
}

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

/** Ranges no instance reaches: private, shared, link-local (the clouds' metadata) and loopback addresses. */
export const privateRanges = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8"] as const;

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

  /** What gives the host its rights in a network's namespace: the instance role, for its service account. */
  const roleBinding = (network: string, namespace: string): Manifest => ({
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "RoleBinding",
    metadata: { name: "cloud-games-host", namespace, labels: networkLabels(network) },
    roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: setup.instanceRole },
    subjects: [{ kind: "ServiceAccount", name: setup.serviceAccount, namespace: setup.hostNamespace }],
  });

  /** The objects of a network: its namespace first, the RoleBinding that gives the host its rights there next. */
  const network = (network: string, namespaceName: string): ReadonlyArray<Manifest> => {
    const metadata = (name: string) => ({ name, namespace: namespaceName, labels: networkLabels(network) });
    const { limits } = setup;
    const nodes: ReadonlyArray<Manifest> = setup.egress.nodePorts.length === 0 ? [] : [{
      apiVersion: "cilium.io/v2",
      kind: "CiliumNetworkPolicy",
      metadata: metadata("cloud-games-nodes"),
      spec: {
        endpointSelector: {},
        egress: [{ toEntities: ["host", "remote-node"], toPorts: [{ ports: Array.map(setup.egress.nodePorts, ({ port, protocol }) => ({ port: `${port}`, protocol })) }] }],
      },
    }];
    return [
      namespace(network, namespaceName),
      roleBinding(network, namespaceName),
      {
        apiVersion: "v1",
        kind: "ResourceQuota",
        metadata: metadata("cloud-games"),
        spec: {
          hard: {
            pods: `${limits.instances}`,
            "requests.memory": `${limits.memoryMiB}Mi`,
            "limits.memory": `${limits.memoryMiB}Mi`,
            "requests.storage": `${limits.storageMiB}Mi`,
          },
        },
      },
      {
        apiVersion: "v1",
        kind: "LimitRange",
        metadata: metadata("cloud-games"),
        spec: {
          limits: [
            {
              type: "Container",
              default: { memory: "256Mi", cpu: `${setup.cpu.limitMilli}m` },
              defaultRequest: { memory: "256Mi", cpu: "50m" },
              max: { memory: `${limits.memoryMiB}Mi` },
            },
            { type: "PersistentVolumeClaim", max: { storage: `${limits.storageMiB}Mi` } },
          ],
        },
      },
      {
        apiVersion: "networking.k8s.io/v1",
        kind: "NetworkPolicy",
        metadata: metadata("cloud-games"),
        spec: {
          podSelector: {},
          policyTypes: ["Ingress", "Egress"],
          // No ingress: players reach a server through its connector, which dials out.
          ingress: [],
          egress: [
            {
              to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
              ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }],
            },
            { to: [{ ipBlock: { cidr: "0.0.0.0/0", except: Array.dedupe([...privateRanges, ...setup.egress.except]) } }] },
          ],
        },
      },
      ...nodes,
    ];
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
    const cpuRequest = spec.resources.cpuMilli ?? setup.cpu.requestMilli;
    const cpuLimit = Math.max(cpuRequest, setup.cpu.limitMilli);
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
              resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { cpu: "200m", memory: "64Mi" } },
              securityContext: hardened,
            }],
            containers: [{
              name: "server",
              image: options.image,
              env: [{ name: "JAVA_TOOL_OPTIONS", value: java }],
              volumeMounts: [...volumeMounts, { name: "tmp", mountPath: "/tmp" }, { name: "secret", mountPath: secretFolder, readOnly: true }],
              resources: { requests: { cpu: `${cpuRequest}m`, memory }, limits: { cpu: `${cpuLimit}m`, memory } },
              securityContext: hardened,
            }],
            volumes: [
              data === undefined ? { name: "data", emptyDir: { sizeLimit: "4Gi" } } : { name: "data", persistentVolumeClaim: { claimName: data } },
              ...Array.map(under, ({ claim }) => ({ name: claim, persistentVolumeClaim: { claimName: claim } })),
              { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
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
