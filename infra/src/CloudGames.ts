import * as Kubernetes from "@alchemy.run/kubernetes";
import { BunServices } from "@effect/platform-bun";
import * as Images from "@minekube/host-kubernetes/Images";
import { HostConfig } from "@minekube/host-kubernetes/Config";
import { Array, Effect, FileSystem, Hash, Path, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { kubeconfig } from "./Cluster.ts";

/** The runtime the host runs on: Bun's distroless image, by digest, with the host bundled at deploy. */
const runtime = "oven/bun:1.4.4-distroless";
/** Where the host's projected token for the Minekube API lies. */
const tokenDirectory = "/var/run/secrets/minekube/api";
/** The account the host runs as. */
export const hostAccount = "cloud-games-host";
/** The namespace a stage's host runs in. */
export const hostNamespaceOf = (stage: string) => `cloud-games-${stage}`;

const Versions = Schema.Array(Schema.Struct({ version: Schema.String }));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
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
 *   prefix and labels, Pod Security `restricted` included, and bind only the instance role to itself, there; and pods
 *   in its namespaces get no host access, run only its images and no other runtime.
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
  /** The node's address and the ports the relay holds on it, which instances reach. */
  readonly relayPorts: ReadonlyArray<number>;
}) {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });
  const namespace = hostNamespaceOf(options.stage);
  const prefix = `cg-${options.stage}-`;
  const instanceRole = `cloud-games-instances-${options.stage}`;
  const hostRole = `cloud-games-host-${options.stage}`;
  const images = "ghcr.io/minekube/minekube-";
  const user = `system:serviceaccount:${namespace}:${hostAccount}`;
  const labels = { "app.kubernetes.io/name": "cloud-games-host", "app.kubernetes.io/instance": options.stage };

  const deployed = yield* Effect.gen(function* () {
    const program = yield* bundle;
    const paper = yield* versionsOf("paper-runtime");
    const minestom = yield* versionsOf("minestom-runtime");
    const resolve = yield* Images.resolver(0);
    const image = yield* resolve(runtime);
    return { program, versions: { paper, minestom }, image };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time build and lookup on its own: its entry point, with the Bun services and the HTTP client it runs on.
  }).pipe(Effect.provide([BunServices.layer, FetchHttpClient.layer]), Effect.orDie);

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
    cpu: { requestMilli: 100, limitMilli: 2000 },
    egress: {
      // The cluster's services: an instance reaches only the internet, DNS and the relay.
      except: ["10.96.0.0/12"],
      nodePorts: Array.map(options.relayPorts, (port) => ({ port, protocol: "TCP" as const })),
    },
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
        { apiGroups: [""], resources: ["namespaces"], verbs: ["get", "list", "create", "patch", "update", "delete"] },
        { apiGroups: ["rbac.authorization.k8s.io"], resources: ["rolebindings"], verbs: ["get", "create", "patch", "update"] },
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
  // What the host does in a network's namespace, where its own RoleBinding grants it. Volumes outlive their instances:
  // no delete of claims, which go only with the namespace once none is left.
  yield* Kubernetes.Manifest("CloudGamesInstanceRole", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRole",
      metadata: { name: instanceRole, labels },
      rules: [
        { apiGroups: ["apps"], resources: ["statefulsets"], verbs: ["get", "list", "watch", "create", "patch", "update", "delete"] },
        { apiGroups: [""], resources: ["configmaps", "secrets", "resourcequotas", "limitranges"], verbs: ["get", "list", "watch", "create", "patch", "update", "delete"] },
        { apiGroups: ["networking.k8s.io"], resources: ["networkpolicies"], verbs: ["get", "list", "watch", "create", "patch", "update", "delete"] },
        { apiGroups: ["cilium.io"], resources: ["ciliumnetworkpolicies"], verbs: ["get", "list", "watch", "create", "patch", "update", "delete"] },
        { apiGroups: [""], resources: ["persistentvolumeclaims"], verbs: ["get", "list", "watch", "create", "patch"] },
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
  // Security stays `restricted`. It binds only the instance role, only to itself, only in those.
  const label = (object: string, key: string, value: string) => `('${key}' in ${object}.metadata.labels) && ${object}.metadata.labels['${key}'] == '${value}'`;
  const ownNamespace = (object: string) =>
    `${object}.metadata.name.startsWith('${prefix}') && has(${object}.metadata.labels) && ` +
    `${label(object, "minekube.com/managed-by", "cloud-games")} && ${label(object, "minekube.com/host", namespace)}`;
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
          ],
        },
        matchConditions: [{ name: "host", expression: `request.userInfo.username == '${user}'` }],
        validations: [
          {
            expression: `request.resource.resource != 'namespaces' || ((request.operation == 'DELETE' || (${ownNamespace("object")} && ` +
              `${label("object", "pod-security.kubernetes.io/enforce", "restricted")})) && (request.operation == 'CREATE' || (${ownNamespace("oldObject")})))`,
            message: `The Cloud Games host makes and changes only namespaces named ${prefix}* with its labels and Pod Security restricted`,
          },
          {
            expression: `request.resource.resource != 'rolebindings' || (namespaceObject != null && ${ownNamespace("namespaceObject")} && ` +
              `object.roleRef.kind == 'ClusterRole' && object.roleRef.name == '${instanceRole}' && ` +
              `has(object.subjects) && object.subjects.all(s, s.kind == 'ServiceAccount' && s.name == '${hostAccount}' && s.namespace == '${namespace}'))`,
            message: `The Cloud Games host binds only ${instanceRole}, to itself, in its own namespaces`,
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
  // The servers of its namespaces: no host access, no other runtime, and only the images of Minekube's runtimes.
  const platforms = ["paper", "minestom"] as const;
  const runtimeImage = (container: string) => `(${Array.join(Array.map(platforms, (platform) => `${container}.image.startsWith('${images}${platform}@sha256:')`), " || ")})`;
  const podPolicy = `cloud-games-pods-${options.stage}`;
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
            expression: "!has(object.spec.runtimeClassName)",
            message: "Cloud Games servers run on the default runtime",
          },
          {
            expression: "object.spec.containers.all(c, !has(c.securityContext) || !has(c.securityContext.privileged) || !c.securityContext.privileged) && " +
              "(!has(object.spec.initContainers) || object.spec.initContainers.all(c, !has(c.securityContext) || !has(c.securityContext.privileged) || !c.securityContext.privileged))",
            message: "No privileged Cloud Games servers",
          },
          {
            expression: `object.spec.containers.all(c, ${runtimeImage("c")}) && (!has(object.spec.initContainers) || object.spec.initContainers.all(c, ${runtimeImage("c")}))`,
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

  const configMap = yield* Kubernetes.Manifest("CloudGamesConfig", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "cloud-games-host", namespace: hostNamespace.name, labels }, data: { "config.json": `${config}\n` } },
  });
  const programMap = yield* Kubernetes.Manifest("CloudGamesProgram", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "cloud-games-host-program", namespace: hostNamespace.name, labels }, data: { "main.js": deployed.program } },
  });
  // A new program or config restarts the host.
  const revisionJson = yield* encodeJson([deployed.program, config]).pipe(Effect.orDie);
  const revision = (Hash.string(revisionJson) >>> 0).toString(16);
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
          metadata: { labels, annotations: { "minekube.com/revision": revision } },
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
