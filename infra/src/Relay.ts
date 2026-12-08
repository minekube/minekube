import * as Kubernetes from "@alchemy.run/kubernetes";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import { kubeconfig } from "./Cluster.ts";
import * as Image from "./Image.ts";

const labels = { "app.kubernetes.io/name": "minekube-relay" };

/**
 * The namespace of a stage's relay and hub, with the accounts the Minekube API trusts there: `relay` and `mk-admin`.
 * Identities only: neither account may do anything in the cluster, the Minekube API is what trusts their tokens.
 * `mk-admin` is the account whose tokens (`kubectl create token mk-admin`) let `mk` manage the stage's networks.
 */
export const RelayAccounts = Effect.fn(function* (options: {
  /** The namespace, made here. */
  readonly namespace: string;
}) {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });
  const namespace = yield* Kubernetes.Manifest("RelayNamespace", {
    cluster,
    manifest: { apiVersion: "v1", kind: "Namespace", metadata: { name: options.namespace } },
  });
  yield* Kubernetes.Manifest("RelayAccount", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "relay", namespace: namespace.name, labels }, automountServiceAccountToken: false },
  });
  yield* Kubernetes.Manifest("AdminAccount", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "mk-admin", namespace: namespace.name }, automountServiceAccountToken: false },
  });
  return { namespace: namespace.name };
});

/**
 * A public relay (`apps/platform/relay`) in a Kubernetes cluster: Java players reach `<network>.<domain>` on port 25565,
 * connectors reach its iroh relay over HTTPS at `https://<host>`, with a certificate the relay gets from Let's
 * Encrypt itself. It runs in the node's network, so 25565, 443 and 80 are the node's own ports and nothing sits in
 * between; one relay per address of a node, replaced (never rolled) on a change, as two cannot hold the same ports.
 * The relay shows the Minekube API its service account's projected token (`RelayAccounts`), which Kubernetes renews.
 * No static token exists.
 */
export const Relay = Effect.fn(function* (options: {
  /** The namespace `RelayAccounts` made. */
  readonly namespace: Alchemy.Input<string>;
  /** The node the relay runs on, by its `kubernetes.io/hostname`: the one that holds its address. */
  readonly node: string;
  /** The node's public IPv4 the relay holds 25565, 443 and 80 on, and its DNS names: one relay per address. */
  readonly address: string;
  /** The name connectors reach the iroh relay at, e.g. `relay.staging.minekube.net`. */
  readonly host: string;
  /** Networks are reached at `<network>.<domain>`. */
  readonly domain: string;
  /** The Minekube API the relay looks routes up in and announces itself to. */
  readonly api: string;
  /** Where the relay runs, a label on the instances homed here. */
  readonly region: string;
}) {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });

  // What CI last published from main (`.github/workflows/relay-image.yml`), by digest.
  const image = yield* Image.pinned("minekube/minekube-relay", "main").pipe(Effect.orDie);
  const namespace = options.namespace;

  // The relay's key and the certificate with its ACME account: the key is how connectors recognize the relay,
  // and Let's Encrypt limits how often a name gets a new certificate.
  yield* Kubernetes.Manifest("RelayData", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: "relay-data", namespace, labels },
      spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } },
    },
  });
  const deployment = yield* Kubernetes.Manifest("Relay", {
    cluster,
    manifest: {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "relay", namespace, labels },
      spec: {
        replicas: 1,
        strategy: { type: "Recreate" },
        selector: { matchLabels: labels },
        template: {
          metadata: { labels },
          spec: {
            serviceAccountName: "relay",
            hostNetwork: true,
            dnsPolicy: "ClusterFirstWithHostNet",
            nodeSelector: { "kubernetes.io/hostname": options.node },
            automountServiceAccountToken: false,
            terminationGracePeriodSeconds: 10,
            // Its address may come up after it, as after a reboot, when NodeAddress adds a Floating IP: it waits for
            // it rather than fail to bind.
            initContainers: [
              {
                name: "address",
                image: Image.alpine,
                command: ["sh", "-c", `until ip -4 addr show | grep -q " ${options.address}/"; do echo "waiting for ${options.address} on the node"; sleep 2; done`],
                resources: { requests: { cpu: "5m", memory: "8Mi" }, limits: { cpu: "50m", memory: "16Mi" } },
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 65534,
                  runAsGroup: 65534,
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"] },
                },
              },
            ],
            containers: [
              {
                name: "relay",
                image,
                env: [
                  { name: "MINEKUBE_API", value: options.api },
                  { name: "MINEKUBE_API_TOKEN_FILE", value: "/var/run/secrets/minekube/api/token" },
                  { name: "MINEKUBE_NETWORK_DOMAIN", value: options.domain },
                  { name: "MINEKUBE_RELAY_REGION", value: options.region },
                  { name: "MINEKUBE_RELAY_LISTEN", value: `${options.address}:25565` },
                  { name: "MINEKUBE_RELAY_TLS_DOMAIN", value: options.host },
                  { name: "MINEKUBE_RELAY_HTTPS_LISTEN", value: `${options.address}:443` },
                  // With TLS, plain HTTP only answers iroh's captive portal check.
                  { name: "MINEKUBE_RELAY_HTTP_LISTEN", value: `${options.address}:80` },
                  { name: "MINEKUBE_RELAY_KEY", value: "/data/relay.key" },
                  { name: "MINEKUBE_RELAY_TLS_CACHE", value: "/data/acme" },
                ],
                // On its address only, so the scheduler places a relay of another address on the same node.
                ports: [
                  { name: "minecraft", containerPort: 25565, hostIP: options.address },
                  { name: "https", containerPort: 443, hostIP: options.address },
                  { name: "http", containerPort: 80, hostIP: options.address },
                ],
                volumeMounts: [
                  { name: "data", mountPath: "/data" },
                  { name: "api-token", mountPath: "/var/run/secrets/minekube/api", readOnly: true },
                ],
                // The node is shared with other workloads, and with another stage's relay.
                resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "1", memory: "256Mi" } },
                // Root only to bind 443 and 80 on the node; nothing else.
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] },
                },
              },
            ],
            volumes: [
              { name: "data", persistentVolumeClaim: { claimName: "relay-data" } },
              // The token the API trusts for relays: for its URL only, an hour long, renewed by the kubelet.
              {
                name: "api-token",
                projected: { sources: [{ serviceAccountToken: { path: "token", audience: options.api, expirationSeconds: 3600 } }] },
              },
            ],
          },
        },
      },
    },
  });
  return { image, deployment: deployment.name };
});
