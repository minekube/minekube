/**
 * What fences Cloud Games' host and its servers in the cluster, as manifests: pure functions of the stage's setup, so
 * their CEL and their rules are tested on their own (`test/CloudGamesPolicies.test.ts`), and `CloudGames.ts` applies
 * them.
 *
 * - `admission`: ValidatingAdmissionPolicies and their bindings, the host's one for each kind. The host may touch only namespaces of its own
 *   (its prefix and labels, Pod Security `restricted` at the latest version), bind only the instance role to itself
 *   there, and hold each network's ResourceQuota and LimitRange to the ceilings; pods in its namespaces get no host
 *   access, no token, no other node, priority or runtime, no more than a server's resources, only its images, and in a
 *   network whose egress is not `open` a server's CPU and bandwidth of the limited ones; no pod or claim is made before
 *   the network's quota.
 * - `traffic`: two CiliumClusterwideNetworkPolicies. Every server of the host's namespaces reaches the web (TCP 80 and
 *   443) and DNS of its nameservers on the internet, and the relay's port on the nodes; one of a network whose
 *   namespace says `minekube.com/egress: open` reaches any port on the internet. Nothing of the cluster or the cloud
 *   besides, and nobody connects to them.
 */
import type { KubernetesManifest } from "@alchemy.run/kubernetes";
import * as Objects from "@minekube/host-kubernetes/Objects";
import { Array, Record } from "effect";

/** A stage's Cloud Games setup, as its policies need it. */
export interface Fence {
  readonly stage: string;
  /** The namespace the host runs in, which its networks' namespaces carry as their label `minekube.com/host`. */
  readonly hostNamespace: string;
  /** Network namespaces are `<prefix><network>`. */
  readonly prefix: string;
  /** The host's user, as the Kubernetes API sees its service account. */
  readonly user: string;
  readonly hostAccount: string;
  readonly instanceRole: string;
  readonly priorityClass: string;
  /** Images are `<images><platform>@sha256:…`. */
  readonly images: string;
  readonly sandbox: { readonly name: string; readonly overheadMiB: number };
  /** Every network's ceiling here. */
  readonly ceiling: Objects.Ceiling;
  readonly cpu: { readonly requestMilli: number; readonly limitMilli: number };
  /** What a server of a network whose egress is limited gets (`Setup.limited`). */
  readonly limited: { readonly cpuMilli: number; readonly egressMbit: number };
  readonly nameservers: ReadonlyArray<string>;
  /** The ranges no server reaches: the cluster's, the cloud's, the private ones. */
  readonly privateRanges: ReadonlyArray<string>;
  /** The relay's port on the nodes. */
  readonly relayPort: number;
}

/** A manifest, keyed by the id Alchemy knows it by. */
export type Named = readonly [id: string, manifest: KubernetesManifest];

/** The platforms whose runtime images the servers run. */
const platforms = ["paper", "minestom"] as const;
/** What the cluster gives every pod: the taints of a node that is not ready or unreachable, for five minutes. */
const defaultTolerations = ["node.kubernetes.io/not-ready", "node.kubernetes.io/unreachable"];

/** `key` of `object`'s labels is `value`. */
const label = (object: string, key: string, value: string) => `('${key}' in ${object}.metadata.labels) && ${object}.metadata.labels['${key}'] == '${value}'`;
/** `value` is at most `ceiling`, as quantities. */
const atMost = (value: string, ceiling: string) => `quantity(${value}).compareTo(quantity('${ceiling}')) <= 0`;
/** Each key of `ceilings` is in `map`, at most its ceiling. */
const within = (map: string, ceilings: Readonly<Record<string, string>>) =>
  Array.join(Array.map(Record.toEntries(ceilings), ([key, ceiling]) => `('${key}' in ${map} && ${atMost(`${map}['${key}']`, ceiling)})`), " && ");

/** The policy and binding names of a stage. */
export const names = (stage: string) => ({
  host: (resource: string) => `cloud-games-host-${resource}-${stage}`,
  pods: `cloud-games-pods-${stage}`,
  quota: `cloud-games-quota-${stage}`,
  traffic: `cloud-games-${stage}`,
  open: `cloud-games-open-${stage}`,
});

/**
 * The admission policies of a stage and their bindings, each with its Alchemy id: the host's (one for each kind it makes), the pods', the quota's.
 * None when the LimitRange of a network names no ceilings, which it always does.
 */
export const admission = (fence: Fence): ReadonlyArray<Named> | undefined => {
  const { hostNamespace: namespace, prefix } = fence;
  const name = names(fence.stage);
  const labels = { "app.kubernetes.io/name": "cloud-games-host", "app.kubernetes.io/instance": fence.stage };
  const ownNamespace = (object: string) =>
    `${object}.metadata.name.startsWith('${prefix}') && has(${object}.metadata.labels) && ` +
    `${label(object, "minekube.com/managed-by", "cloud-games")} && ${label(object, "minekube.com/host", namespace)}`;
  const quotaCeilings = Objects.quotaOf({ limits: fence.ceiling, overheadMiB: fence.sandbox.overheadMiB });
  const [containerLimits, claimLimits] = Objects.limitsOf({ limits: fence.ceiling, serverCpuMilli: fence.cpu.limitMilli });
  if (containerLimits?.max === undefined || claimLimits?.max === undefined) return undefined;
  const containerCeilings = containerLimits.max;
  const claimCeilings = claimLimits.max;
  const binding = (policy: string, extra: { readonly [key: string]: unknown } = {}): KubernetesManifest => ({
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicyBinding",
    metadata: { name: policy, labels },
    spec: { policyName: policy, validationActions: ["Deny"], ...extra },
  });

  // The host may touch only namespaces of its own: their name has its prefix, their labels say they are its, and Pod
  // Security stays `restricted` at the latest version. Which networks get one is the API's grants, never a list here,
  // so a grant needs no deploy. It binds only the instance role, only to itself, only in those. Its ResourceQuotas and
  // LimitRanges there hold every network to the ceilings here, unscoped. One policy for each kind, so the API server
  // type-checks each expression against the kind it reads (`Cluster.checkPolicies`).
  const hostRules = [
    {
      id: "Namespaces",
      rule: { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE", "DELETE"], resources: ["namespaces"] },
      expression: `(request.operation == 'DELETE' || (${ownNamespace("object")} && ` +
        `${label("object", "pod-security.kubernetes.io/enforce", "restricted")} && ${label("object", "pod-security.kubernetes.io/enforce-version", "latest")})) && ` +
        `(request.operation == 'CREATE' || (${ownNamespace("oldObject")}))`,
      message: `The Cloud Games host makes and changes only namespaces of its own, ${prefix}*, with its labels and Pod Security restricted at the latest version`,
    },
    {
      id: "RoleBindings",
      rule: { apiGroups: ["rbac.authorization.k8s.io"], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["rolebindings"] },
      expression: `namespaceObject != null && ${ownNamespace("namespaceObject")} && ` +
        `object.roleRef.kind == 'ClusterRole' && object.roleRef.name == '${fence.instanceRole}' && ` +
        `has(object.subjects) && object.subjects.all(s, s.kind == 'ServiceAccount' && s.name == '${fence.hostAccount}' && s.namespace == '${namespace}')`,
      message: `The Cloud Games host binds only ${fence.instanceRole}, to itself, in its own namespaces`,
    },
    {
      id: "ResourceQuotas",
      rule: { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["resourcequotas"] },
      expression: `has(object.spec.hard) && ${within("object.spec.hard", quotaCeilings)} && !has(object.spec.scopes) && !has(object.spec.scopeSelector)`,
      message: `A network's ResourceQuota holds it to at most ${Array.join(Array.map(Record.toEntries(quotaCeilings), ([key, value]) => `${key} ${value}`), ", ")}, unscoped`,
    },
    {
      id: "LimitRanges",
      rule: { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE"], resources: ["limitranges"] },
      expression: "has(object.spec.limits) && " +
        "object.spec.limits.exists(l, l.type == 'Container') && object.spec.limits.exists(l, l.type == 'PersistentVolumeClaim') && " +
        `object.spec.limits.all(l, (l.type != 'Container' || (has(l.max) && ${within("l.max", containerCeilings)})) && ` +
        `(l.type != 'PersistentVolumeClaim' || (has(l.max) && ${within("l.max", claimCeilings)})))`,
      message: "A network's LimitRange holds a server to at most the ceilings of this host",
    },
  ] as const;
  const hostPolicies = Array.flatMap(hostRules, ({ id, rule, expression, message }): ReadonlyArray<Named> => {
    const policy = name.host(rule.resources[0]);
    return [
      [`CloudGamesHost${id}Policy`, {
        apiVersion: "admissionregistration.k8s.io/v1",
        kind: "ValidatingAdmissionPolicy",
        metadata: { name: policy, labels },
        spec: {
          failurePolicy: "Fail",
          matchConstraints: { resourceRules: [rule] },
          matchConditions: [{ name: "host", expression: `request.userInfo.username == '${fence.user}'` }],
          validations: [{ expression, message }],
        },
      }],
      [`CloudGamesHost${id}PolicyBinding`, binding(policy)],
    ];
  });

  // The servers of its namespaces: no host access, no other runtime, node, priority or account, no token for the
  // Kubernetes API, at most a server's resources, and only the images of Minekube's runtimes. Unless its namespace
  // says its egress is open, a server's CPU is a limited one's, and its pod's egress bandwidth too.
  const runtimeImage = (container: string) => `(${Array.join(Array.map(platforms, (platform) => `${container}.image.startsWith('${fence.images}${platform}@sha256:')`), " || ")})`;
  const containers = (check: (container: string) => string) =>
    `object.spec.containers.all(c, ${check("c")}) && (!has(object.spec.initContainers) || object.spec.initContainers.all(c, ${check("c")}))`;
  const open = `(namespaceObject != null && has(namespaceObject.metadata.labels) && ${label("namespaceObject", Objects.labels.egress, "open")})`;
  const bandwidth = `${fence.limited.egressMbit}M`;
  const podPolicy = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: name.pods, labels },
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
          expression: `has(object.spec.runtimeClassName) && object.spec.runtimeClassName == '${fence.sandbox.name}'`,
          message: `Cloud Games servers run in the sandbox of the RuntimeClass ${fence.sandbox.name}`,
        },
        {
          expression: "object.spec.containers.all(c, !has(c.securityContext) || !has(c.securityContext.privileged) || !c.securityContext.privileged) && " +
            "(!has(object.spec.initContainers) || object.spec.initContainers.all(c, !has(c.securityContext) || !has(c.securityContext.privileged) || !c.securityContext.privileged))",
          message: "No privileged Cloud Games servers",
        },
        {
          expression: `has(object.spec.priorityClassName) && object.spec.priorityClassName == '${fence.priorityClass}'`,
          message: `Cloud Games servers run at the PriorityClass ${fence.priorityClass}`,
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
          expression: `${open} || (has(object.metadata.annotations) && '${Objects.egressBandwidth}' in object.metadata.annotations && ` +
            `object.metadata.annotations['${Objects.egressBandwidth}'] == '${bandwidth}' && ` +
            containers((c) => `'cpu' in ${c}.resources.limits && ${atMost(`${c}.resources.limits['cpu']`, `${fence.limited.cpuMilli}m`)}`) + ")",
          message: `A Cloud Games server of a network whose egress is not open sends at most ${bandwidth}bit/s and uses at most ${fence.limited.cpuMilli} thousandths of a core`,
        },
        {
          expression: containers(runtimeImage),
          message: `Cloud Games servers run only the images of Minekube's runtimes, by digest: ${Array.join(Array.map(platforms, (platform) => `${fence.images}${platform}@sha256:…`), ", ")}`,
        },
      ],
    },
  };

  // Pods and claims only where the network's ResourceQuota is: one the host leaves out bounds nothing, so nothing runs.
  const quotaPolicy = {
    apiVersion: "admissionregistration.k8s.io/v1",
    kind: "ValidatingAdmissionPolicy",
    metadata: { name: name.quota, labels },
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
  };

  return [
    ...hostPolicies,
    ["CloudGamesPodPolicy", podPolicy],
    ["CloudGamesPodPolicyBinding", binding(name.pods)],
    ["CloudGamesQuotaPolicy", quotaPolicy],
    // The network's own ResourceQuota, in the namespace of what is made; none there is a refusal.
    ["CloudGamesQuotaPolicyBinding", binding(name.quota, { paramRef: { name: "cloud-games", parameterNotFoundAction: "Deny" } })],
  ];
};

/**
 * The traffic of the host's servers, on their namespaces' labels, which the host policy holds: every one reaches the
 * web (TCP 80 and 443: Mojang's session servers, HTTPS APIs, the Minekube API), DNS of its nameservers, and the relay's
 * port on the nodes, where its connector reaches the relay over HTTPS; one of a network whose egress is `open` reaches
 * any port of the internet besides. Nothing of the cluster or the cloud, and nobody connects to them. Cilium adds up
 * what policies allow: the host can make none, so this is all they get. Their bandwidth is the pods' own
 * (`kubernetes.io/egress-bandwidth`), which Cilium's bandwidth manager holds them to on the node's own device: traffic
 * to the relay on the node is not held.
 */
export const traffic = (fence: Fence): ReadonlyArray<Named> => {
  const name = names(fence.stage);
  const labels = { "app.kubernetes.io/name": "cloud-games-host", "app.kubernetes.io/instance": fence.stage };
  const ofHost = {
    "k8s:io.cilium.k8s.namespace.labels.minekube.com/managed-by": "cloud-games",
    "k8s:io.cilium.k8s.namespace.labels.minekube.com/host": fence.hostNamespace,
  };
  const internet = [{ cidr: "0.0.0.0/0", except: fence.privateRanges }];
  const tcp = (port: number) => ({ port: `${port}`, protocol: "TCP" });
  return [
    ["CloudGamesTraffic", {
      apiVersion: "cilium.io/v2",
      kind: "CiliumClusterwideNetworkPolicy",
      metadata: { name: name.traffic, labels },
      spec: {
        endpointSelector: { matchLabels: ofHost },
        // An empty rule: ingress is denied, and nothing is allowed.
        ingress: [{}],
        egress: [
          { toCIDRSet: internet, toPorts: [{ ports: [tcp(443), tcp(80)] }] },
          { toCIDR: Array.map(fence.nameservers, (address) => `${address}/32`), toPorts: [{ ports: [{ port: "53", protocol: "UDP" }, tcp(53)] }] },
          { toEntities: ["host", "remote-node"], toPorts: [{ ports: [tcp(fence.relayPort)] }] },
        ],
      },
    }],
    ["CloudGamesOpenTraffic", {
      apiVersion: "cilium.io/v2",
      kind: "CiliumClusterwideNetworkPolicy",
      metadata: { name: name.open, labels },
      spec: {
        endpointSelector: { matchLabels: { ...ofHost, [`k8s:io.cilium.k8s.namespace.labels.${Objects.labels.egress}`]: "open" } },
        ingress: [{}],
        egress: [{ toCIDRSet: internet }],
      },
    }],
  ];
};
