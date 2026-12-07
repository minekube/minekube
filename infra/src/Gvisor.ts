import * as Kubernetes from "@alchemy.run/kubernetes";
import { Effect, Hash } from "effect";
import { kubeconfig } from "./Cluster.ts";

/**
 * The gVisor release every node runs, pinned with the SHA-256 of its archive per architecture (`SHA256SUMS` of the
 * release). It is the last whose containerd shim speaks the task API v2 of containerd 1.7, which k0s 1.34 runs: from
 * release-20261123.1 on the shim needs containerd 2 (k0s 1.36 or later), and with it the drop-in in version 3.
 */
const release = "release-20261123.0";
const archives = {
  aarch64: "646fa7abdd5400fd11a87572ba6f6eb7c36d9e953e72baf10cc4a031cbee55d8",
  x86_64: "19a7e2fa382d46c8cba71a0469a416c6249e4760a09300626d897aacdf26c45d",
} as const;

/** The RuntimeClass of sandboxed pods, and the containerd runtime it names. */
export const runtimeClass = "gvisor";
export const handler = "runsc";
/**
 * What a sandbox adds to the memory of its pod: the Sentry's and the Gofer's own, 18 to 25 MiB beside a Paper and a
 * Minestom server on the staging node, with room for their page tables and growth. The pod's requests, limits and
 * quota count it on top of its containers', and its server sees it as part of its memory.
 */
export const overheadMiB = 64;

/** Where a node keeps the releases: each in a folder of its own, `runsc` beside the `gvisor-bin` it runs. */
const releases = "/opt/gvisor";
/** k0s reads containerd drop-ins from here, and reloads containerd when one changes. */
const dropIns = "/etc/k0s/containerd.d";

/** containerd's runtime `runsc`, in the version 2 config of containerd 1.7, which k0s merges into its CRI config. */
export const dropIn = `version = 2

[plugins."io.containerd.grpc.v1.cri".containerd.runtimes.${handler}]
  runtime_type = "io.containerd.runsc.v1"
`;

/**
 * Installs the release on the node it runs on, idempotent: the release's folder appears whole or not at all, the
 * links on containerd's PATH are swapped in one rename each, and the drop-in is written only when it differs, since
 * every change of it restarts containerd: no container stops, as each runs in its shim, but for about 7 s none
 * starts or stops and probes that exec fail. Releases other than the pinned one are removed: a sandbox started from
 * one runs on, but its shim then stops it with the new `runsc`, so a new release wants every sandboxed pod restarted
 * (see infra/AGENTS.md).
 */
const install = `set -eu
release=${release}
case "$(uname -m)" in
  aarch64) arch=aarch64 sum=${archives.aarch64} ;;
  x86_64) arch=x86_64 sum=${archives.x86_64} ;;
  *) echo "gVisor has no release for $(uname -m)" >&2; exit 1 ;;
esac
host=/host
folder=$host${releases}/$release
if [ ! -x "$folder/runsc" ]; then
  work=$host${releases}/.download
  rm -rf "$work"
  mkdir -p "$work/release"
  wget -q -O "$work/gvisor.tar.bz2" "https://github.com/gvisor/gvisor/releases/download/$release/gvisor-$arch.tar.bz2"
  echo "$sum  $work/gvisor.tar.bz2" | sha256sum -c -
  tar -xjf "$work/gvisor.tar.bz2" -o -C "$work/release"
  mv "$work/release" "$folder"
  rm -rf "$work"
  echo "installed gVisor $release"
fi
"$folder/runsc" --version
for binary in runsc containerd-shim-runsc-v1; do
  ln -sfn "${releases}/$release/$binary" "$host/usr/local/bin/.$binary.new"
  mv -f "$host/usr/local/bin/.$binary.new" "$host/usr/local/bin/$binary"
done
for old in $host${releases}/release-*; do
  if [ "$old" != "$folder" ]; then rm -rf "$old"; echo "removed $old"; fi
done
cat > /tmp/gvisor.toml <<'EOF'
${dropIn}EOF
if ! cmp -s /tmp/gvisor.toml "$host${dropIns}/gvisor.toml"; then
  cp /tmp/gvisor.toml "$host${dropIns}/gvisor.tmp"
  mv "$host${dropIns}/gvisor.tmp" "$host${dropIns}/gvisor.toml"
  echo "wrote ${dropIns}/gvisor.toml: k0s restarts containerd"
  # k0s waits 3 s for more changes, then containerd is gone for about 7 s: the next container starts after.
  sleep 20
fi
`;

/** The label the installer gives a node once `runsc` is ready there, the release its value: sandboxes run only there. */
export const nodeLabel = "minekube.com/gvisor";

/**
 * gVisor (`runsc`) on every node of the minekube-prod cluster, and the RuntimeClass `gvisor` that runs a pod in it.
 *
 * - A DaemonSet installs it on each node, a new one included, before it idles: its init container downloads the pinned
 *   release from GitHub, checks the archive's SHA-256, unpacks it to `/opt/gvisor/<release>`, links `runsc` and
 *   `containerd-shim-runsc-v1` into `/usr/local/bin` and writes the containerd drop-in of k0s. Only that container
 *   runs as root, with no capabilities, and reaches no more of the node than those three folders. A second one then
 *   labels the node `nodeLabel=<release>`, with a token only it mounts and a policy that lets it change no more of a
 *   node than that label.
 * - The RuntimeClass schedules its pods only on nodes with that label, so none waits on a node without `runsc`.
 * - The platform is gVisor's default, systrap, which needs no KVM: the nodes are VMs without nested virtualization.
 * - A sandboxed pod pays `overheadMiB` of memory on top of its containers'.
 */
export const Gvisor = Effect.fn(function* () {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });
  const labels = { "app.kubernetes.io/name": "gvisor-installer" };
  const namespace = yield* Kubernetes.Manifest("GvisorNamespace", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "Namespace",
      // Its pods reach into the nodes' folders, which only the privileged Pod Security level allows.
      metadata: { name: "gvisor", labels: { ...labels, "pod-security.kubernetes.io/enforce": "privileged" } },
    },
  });
  // Named by its content and never changed: a new script is a new ConfigMap, so the installer's pods start on it and
  // never on the one before, which a ConfigMap changed in place may still be when a pod starts.
  const script = yield* Kubernetes.Manifest("GvisorInstallScript", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: `gvisor-install-${(Hash.string(install) >>> 0).toString(16)}`, namespace: namespace.name, labels },
      immutable: true,
      data: { "install.sh": install },
    },
  });

  // The installer's account, which labels the node it runs on and nothing else.
  const account = yield* Kubernetes.Manifest("GvisorInstallerAccount", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "gvisor-installer", namespace: namespace.name, labels }, automountServiceAccountToken: false },
  });
  // The namespace and account by their names here: a policy's expression is a string at plan time.
  const user = "system:serviceaccount:gvisor:gvisor-installer";
  const role = yield* Kubernetes.Manifest("GvisorInstallerRole", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRole",
      metadata: { name: "gvisor-installer", labels },
      rules: [{ apiGroups: [""], resources: ["nodes"], verbs: ["get", "patch"] }],
    },
  });
  yield* Kubernetes.Manifest("GvisorInstallerBinding", {
    cluster,
    manifest: {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "ClusterRoleBinding",
      metadata: { name: "gvisor-installer", labels },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: role.name },
      subjects: [{ kind: "ServiceAccount", name: account.name, namespace: namespace.name }],
    },
  });
  // Patching a node could change its taints or any label; this holds the installer to `nodeLabel`.
  const policy = "gvisor-installer-node-label";
  yield* Kubernetes.Manifest("GvisorInstallerPolicy", {
    cluster,
    manifest: {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicy",
      metadata: { name: policy, labels },
      spec: {
        failurePolicy: "Fail",
        matchConstraints: { resourceRules: [{ apiGroups: [""], apiVersions: ["v1"], operations: ["UPDATE"], resources: ["nodes"] }] },
        matchConditions: [{ name: "installer", expression: `request.userInfo.username == '${user}'` }],
        validations: [
          { expression: "object.spec == oldObject.spec", message: "The gVisor installer changes no node's spec" },
          {
            expression: "has(object.metadata.annotations) == has(oldObject.metadata.annotations) && " +
              "(!has(object.metadata.annotations) || object.metadata.annotations == oldObject.metadata.annotations)",
            message: "The gVisor installer changes no node's annotations",
          },
          {
            expression: `oldObject.metadata.labels.all(k, k == '${nodeLabel}' || (k in object.metadata.labels && object.metadata.labels[k] == oldObject.metadata.labels[k])) && ` +
              `object.metadata.labels.all(k, k == '${nodeLabel}' || k in oldObject.metadata.labels)`,
            message: `The gVisor installer changes no node label but ${nodeLabel}`,
          },
        ],
      },
    },
  });
  yield* Kubernetes.Manifest("GvisorInstallerPolicyBinding", {
    cluster,
    manifest: {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicyBinding",
      metadata: { name: policy, labels },
      spec: { policyName: policy, validationActions: ["Deny"] },
    },
  });

  const hardened = {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
    seccompProfile: { type: "RuntimeDefault" },
  };
  yield* Kubernetes.Manifest("GvisorInstaller", {
    cluster,
    manifest: {
      apiVersion: "apps/v1",
      kind: "DaemonSet",
      metadata: { name: "gvisor-installer", namespace: namespace.name, labels },
      spec: {
        selector: { matchLabels: labels },
        // One node at a time: a changed drop-in restarts containerd on the node it is written on.
        updateStrategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 1 } },
        template: {
          // A new script, a new release among it, reinstalls: the pod template names its ConfigMap.
          metadata: { labels, annotations: { "minekube.com/gvisor-release": release } },
          spec: {
            serviceAccountName: account.name,
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            // Every node, whatever its taints: a node without gVisor cannot start a sandboxed pod.
            tolerations: [{ operator: "Exists" }],
            nodeSelector: { "kubernetes.io/os": "linux" },
            terminationGracePeriodSeconds: 5,
            initContainers: [
              {
                name: "install",
                image: "alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc",
                command: ["sh", "/etc/gvisor-install/install.sh"],
                // Root owns the folders it writes: no capability is needed for that.
                securityContext: { runAsUser: 0, runAsGroup: 0, runAsNonRoot: false, ...hardened },
                resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "1", memory: "256Mi" } },
                volumeMounts: [
                  { name: "script", mountPath: "/etc/gvisor-install", readOnly: true },
                  { name: "tmp", mountPath: "/tmp" },
                  { name: "releases", mountPath: `/host${releases}` },
                  { name: "bin", mountPath: "/host/usr/local/bin" },
                  { name: "drop-ins", mountPath: `/host${dropIns}` },
                ],
              },
              {
                // Once runsc is ready: the node takes sandboxed pods.
                name: "label",
                image: "registry.k8s.io/kubectl:v1.34.1@sha256:59bafa07ff3a6d4b417e7633ddb9d79a9606ca98bf64bac080b3e65748669250",
                args: ["label", "node", "$(NODE_NAME)", `${nodeLabel}=${release}`, "--overwrite"],
                env: [{ name: "NODE_NAME", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } }, { name: "HOME", value: "/tmp" }],
                securityContext: { runAsUser: 65532, runAsGroup: 65532, runAsNonRoot: true, ...hardened },
                resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { cpu: "200m", memory: "128Mi" } },
                volumeMounts: [{ name: "tmp", mountPath: "/tmp" }, { name: "token", mountPath: "/var/run/secrets/kubernetes.io/serviceaccount", readOnly: true }],
              },
            ],
            containers: [
              {
                // Holds the node's place in the DaemonSet once installed, and nothing else.
                name: "idle",
                image: "registry.k8s.io/pause:3.10.1@sha256:278fb9dbcca9518083ad1e11276933a2e96f23de604a3a08cc3c80002767d24c",
                securityContext: { runAsUser: 65535, runAsGroup: 65535, runAsNonRoot: true, ...hardened },
                resources: { requests: { cpu: "1m", memory: "8Mi" }, limits: { cpu: "10m", memory: "16Mi" } },
              },
            ],
            volumes: [
              { name: "script", configMap: { name: script.name } },
              { name: "tmp", emptyDir: { sizeLimit: "16Mi" } },
              { name: "releases", hostPath: { path: releases, type: "DirectoryOrCreate" } },
              { name: "bin", hostPath: { path: "/usr/local/bin", type: "Directory" } },
              { name: "drop-ins", hostPath: { path: dropIns, type: "DirectoryOrCreate" } },
              {
                name: "token",
                projected: {
                  sources: [
                    { serviceAccountToken: { path: "token", expirationSeconds: 600 } },
                    { configMap: { name: "kube-root-ca.crt", items: [{ key: "ca.crt", path: "ca.crt" }] } },
                    { downwardAPI: { items: [{ path: "namespace", fieldRef: { fieldPath: "metadata.namespace" } }] } },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  });
  yield* Kubernetes.Manifest("GvisorRuntimeClass", {
    cluster,
    manifest: {
      apiVersion: "node.k8s.io/v1",
      kind: "RuntimeClass",
      metadata: { name: runtimeClass, labels },
      handler,
      overhead: { podFixed: { memory: `${overheadMiB}Mi` } },
      // Only where the installer has put the pinned release.
      scheduling: { nodeSelector: { [nodeLabel]: release } },
    },
  });
  return { runtimeClass, release };
});
