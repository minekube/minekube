import * as Kubernetes from "@alchemy.run/kubernetes";
import * as Alchemy from "alchemy";
import { Effect, Hash } from "effect";
import { kubeconfig } from "./Cluster.ts";
import * as Image from "./Image.ts";

/**
 * Keeps `address` on the network interface that holds `primary`: adds it when missing, at start and every 10 s, as
 * systemd-networkd may drop an address it does not know when it configures the interface again. Runtime only: no
 * netplan file, so at boot the node's own address comes up alone, and kubelet, which runs without `--node-ip`, keeps
 * it as the node's InternalIP. The address returns once this pod runs. Added after the node's own, it is listed after
 * it.
 */
const script = (options: { readonly primary: string; readonly address: string }) => `set -eu
primary=${options.primary}
address=${options.address}
interface=$(ip -4 addr show | awk -v primary="$primary" '$1 == "inet" && index($2, primary "/") == 1 { print $NF }')
if [ -z "$interface" ]; then echo "No interface holds $primary" >&2; exit 1; fi
trap 'exit 0' TERM INT
while true; do
  if ! ip -4 addr show dev "$interface" | grep -q " $address/"; then
    ip addr add "$address/32" dev "$interface"
    echo "added $address to $interface"
  fi
  sleep 10 &
  wait $!
done
`;

/**
 * A public IPv4 of a node besides its own, such as a Hetzner Floating IP assigned to it, so that a second relay holds
 * 25565, 443 and 80 there. The cloud routes the address to the node; this keeps it on the node's interface from a
 * DaemonSet held to that one node, whose one container runs in the node's network as root with `NET_ADMIN` only and
 * nothing of the node's files. Its liveness probe checks the address. It runs at the node's critical priority with
 * its memory guaranteed, so nothing evicts it.
 *
 * Nothing removes the address: a pod that stops cannot tell a new version of itself from the stage going away, and
 * the relay must keep it while the pod is replaced. Once the DaemonSet is gone, an admin removes it on the node
 * (`ip addr del <address>/32 dev <interface>`), or it goes with the next reboot.
 */
export const NodeAddress = Effect.fn(function* (options: {
  /** The namespace it runs in. */
  readonly namespace: Alchemy.Input<string>;
  /** The node, by its `kubernetes.io/hostname`. */
  readonly node: string;
  /** The node's own address, which tells the interface. */
  readonly primary: string;
  /** The address to keep there. */
  readonly address: string;
}) {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });
  const labels = { "app.kubernetes.io/name": "node-address" };
  const install = script(options);
  const config = yield* Kubernetes.Manifest("NodeAddressScript", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "node-address", namespace: options.namespace, labels }, data: { "address.sh": install } },
  });
  const daemonSet = yield* Kubernetes.Manifest("NodeAddress", {
    cluster,
    manifest: {
      apiVersion: "apps/v1",
      kind: "DaemonSet",
      metadata: { name: "node-address", namespace: options.namespace, labels },
      spec: {
        selector: { matchLabels: labels },
        template: {
          // A new script runs again: the pod template changes with it.
          metadata: { labels, annotations: { "minekube.com/script": (Hash.string(install) >>> 0).toString(16) } },
          spec: {
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            hostNetwork: true,
            nodeSelector: { "kubernetes.io/hostname": options.node },
            tolerations: [{ operator: "Exists" }],
            priorityClassName: "system-node-critical",
            terminationGracePeriodSeconds: 5,
            containers: [
              {
                name: "address",
                image: Image.alpine,
                command: ["sh", "/etc/node-address/address.sh"],
                securityContext: {
                  runAsUser: 0,
                  runAsGroup: 0,
                  runAsNonRoot: false,
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"], add: ["NET_ADMIN"] },
                  seccompProfile: { type: "RuntimeDefault" },
                },
                resources: { requests: { cpu: "5m", memory: "16Mi" }, limits: { cpu: "100m", memory: "16Mi" } },
                // The address is on the node; the loop adds it back within 10 s, a restart at once.
                livenessProbe: {
                  exec: { command: ["sh", "-c", `ip -4 addr show | grep -q " ${options.address}/"`] },
                  initialDelaySeconds: 15,
                  periodSeconds: 20,
                  failureThreshold: 3,
                },
                volumeMounts: [{ name: "script", mountPath: "/etc/node-address", readOnly: true }],
              },
            ],
            volumes: [{ name: "script", configMap: { name: config.name } }],
          },
        },
      },
    },
  });
  return { daemonSet: daemonSet.name };
});
