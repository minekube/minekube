import * as Kubernetes from "@alchemy.run/kubernetes";
import { Effect } from "effect";
import { kubeconfig } from "./Cluster.ts";
import * as Image from "./Image.ts";

/**
 * A public relay (`apps/relay`) in a Kubernetes cluster: Java players reach `<network>.<domain>` on port 25565,
 * connectors reach its iroh relay over HTTPS at `https://<host>`, with a certificate the relay gets from Let's
 * Encrypt itself. It runs in the node's network, so 25565, 443 and 80 are the node's own ports and nothing sits in
 * between; one relay per node, replaced (never rolled) on a change, as two cannot hold the same ports. The relay
 * shows the registry its service account's projected token, which Kubernetes renews; `mk-admin` is the account whose
 * tokens (`kubectl create token mk-admin`) let `mk` manage the stage's networks. No static token exists.
 */
export const Relay = Effect.fn(function* (options: {
  /** The namespace everything of this relay lives in, made here. */
  readonly namespace: string;
  /** The name connectors reach the iroh relay at, e.g. `relay.staging.minekube.net`. */
  readonly host: string;
  /** Networks are reached at `<network>.<domain>`. */
  readonly domain: string;
  /** The registry the relay looks routes up in and announces itself to. */
  readonly registry: string;
  /** Where the relay runs, a label on the instances homed here. */
  readonly region: string;
}) {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });

  // What CI last published from main (`.github/workflows/relay-image.yml`), by digest.
  const image = yield* Image.pinned("minekube/minekube-relay", "main").pipe(Effect.orDie);

  const namespace = yield* Kubernetes.Manifest("RelayNamespace", {
    cluster,
    manifest: { apiVersion: "v1", kind: "Namespace", metadata: { name: options.namespace } },
  });
  const labels = { "app.kubernetes.io/name": "minekube-relay" };
  // The relay's key and the certificate with its ACME account: the key is how connectors recognize the relay,
  // and Let's Encrypt limits how often a name gets a new certificate.
  yield* Kubernetes.Manifest("RelayData", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: "relay-data", namespace: namespace.name, labels },
      spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } },
    },
  });
  // Identities only: neither account may do anything in the cluster, the registry is what trusts their tokens.
  yield* Kubernetes.Manifest("RelayAccount", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "relay", namespace: namespace.name, labels }, automountServiceAccountToken: false },
  });
  yield* Kubernetes.Manifest("AdminAccount", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "mk-admin", namespace: namespace.name }, automountServiceAccountToken: false },
  });
  const deployment = yield* Kubernetes.Manifest("Relay", {
    cluster,
    manifest: {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "relay", namespace: namespace.name, labels },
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
            automountServiceAccountToken: false,
            terminationGracePeriodSeconds: 10,
            containers: [
              {
                name: "relay",
                image,
                env: [
                  { name: "MINEKUBE_REGISTRY", value: options.registry },
                  { name: "MINEKUBE_REGISTRY_TOKEN_FILE", value: "/var/run/secrets/minekube/registry/token" },
                  { name: "MINEKUBE_NETWORK_DOMAIN", value: options.domain },
                  { name: "MINEKUBE_RELAY_REGION", value: options.region },
                  { name: "MINEKUBE_RELAY_LISTEN", value: "0.0.0.0:25565" },
                  { name: "MINEKUBE_RELAY_TLS_DOMAIN", value: options.host },
                  { name: "MINEKUBE_RELAY_HTTPS_LISTEN", value: "0.0.0.0:443" },
                  // With TLS, plain HTTP only answers iroh's captive portal check.
                  { name: "MINEKUBE_RELAY_HTTP_LISTEN", value: "0.0.0.0:80" },
                  { name: "MINEKUBE_RELAY_KEY", value: "/data/relay.key" },
                  { name: "MINEKUBE_RELAY_TLS_CACHE", value: "/data/acme" },
                ],
                ports: [
                  { name: "minecraft", containerPort: 25565 },
                  { name: "https", containerPort: 443 },
                  { name: "http", containerPort: 80 },
                ],
                volumeMounts: [
                  { name: "data", mountPath: "/data" },
                  { name: "registry-token", mountPath: "/var/run/secrets/minekube/registry", readOnly: true },
                ],
                // The node is shared with other workloads.
                resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } },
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
              // The token the registry trusts for relays: for its URL only, an hour long, renewed by the kubelet.
              {
                name: "registry-token",
                projected: { sources: [{ serviceAccountToken: { path: "token", audience: options.registry, expirationSeconds: 3600 } }] },
              },
            ],
          },
        },
      },
    },
  });
  return { image, namespace: namespace.name, deployment: deployment.name };
});
