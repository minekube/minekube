import * as Kubernetes from "@alchemy.run/kubernetes";
import { BunServices } from "@effect/platform-bun";
import * as Project from "@minekube/cli/project";
import type { BundleSource, TrustRule } from "@minekube/network/Registry";
import { RegistryApi } from "@minekube/network/RegistryApi";
import { deployable, registrySelector } from "@minekube/vite/Config";
import { read } from "@minekube/vite/Manifest";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Array, Effect, Hash, Path, Schema } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Cluster from "./Cluster.ts";
import { kubeconfig } from "./Cluster.ts";
import * as Image from "./Image.ts";

/** Where the projected service account token lies, which the connector shows the registry to join. */
const tokenDirectory = "/var/run/secrets/minekube/registry";

class NoRegistry extends Schema.TaggedError<NoRegistry, { readonly brand: unique symbol }>()("NoRegistry", {}) {
  override get message() {
    return "The registry has no URL to set the hub's trust rule at";
  }
}

/**
 * Lets the hub's servers into its network: the network trusts tokens of their service account. Runs when the rule
 * changes (a rotated cluster key included), with a ten-minute token of `mk-admin`, the stage's admin account.
 */
const Trust = Alchemy.Action(
  "HubTrust",
  Effect.fn(function* (input: { readonly registry: string | undefined; readonly namespace: string; readonly network: string; readonly rule: TrustRule }) {
    if (input.registry === undefined) return yield* NoRegistry.make({});
    const token = yield* Cluster.token(input.namespace, "mk-admin", input.rule.audience);
    const registry = yield* HttpApiClient.make(RegistryApi, {
      baseUrl: input.registry,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    });
    yield* registry.admin.trust({ payload: { network: input.network, rule: input.rule } });
    return { network: input.network, subject: input.rule.subject };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- an Alchemy Action runs on its own at deploy: its entry point, with the HTTP client it calls the registry on.
  }, Effect.provide(FetchHttpClient.layer)),
);

class OtherNetwork extends Schema.TaggedError<OtherNetwork, { readonly brand: unique symbol }>()("OtherNetwork", { configured: Schema.String, network: Schema.String }) {
  override get message() {
    return `apps/hub/vite.config.ts deploys the hub to ${this.configured}, but this stack runs it in ${this.network}`;
  }
}

/**
 * Deploys the hub's game as a version of its network, as `mk deploy` does for anyone: each hub server's connector
 * fetches it from the registry, and the runtime swaps it in, players connected. Runs when the bundles change, with a
 * ten-minute token of `mk-admin`.
 */
const Release = Alchemy.Action(
  "HubRelease",
  Effect.fn(function* (input: {
    readonly registry: string | undefined;
    readonly namespace: string;
    readonly network: string;
    readonly selector: string;
    readonly audience: string;
    readonly bundles: ReadonlyArray<BundleSource>;
  }) {
    if (input.registry === undefined) return yield* NoRegistry.make({});
    const token = yield* Cluster.token(input.namespace, "mk-admin", input.audience);
    const registry = yield* HttpApiClient.make(RegistryApi, {
      baseUrl: input.registry,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    });
    const revision = yield* registry.admin.publish({ payload: { network: input.network, selector: input.selector, bundles: input.bundles } });
    return { network: input.network, revision: revision.id };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- an Alchemy Action runs on its own at deploy: its entry point, with the HTTP client it calls the registry on.
  }, Effect.provide(FetchHttpClient.layer)),
);

/**
 * The Minekube hub: a network like any other, here one Paper server with the Minekube runtime
 * (`ghcr.io/minekube/minekube-paper`, the image CI publishes from main, by digest) running `apps/hub` as its game.
 * Its connector dials out to the relay and joins the network with its service account's projected token, which the
 * network trusts (`Trust`); nothing listens outside the pod. Players reach it at `<network>.<domain>`. The game is a
 * version of the network (`Release`): a deploy that changes only the game swaps it live, with players connected.
 */
export const Hub = Effect.fn(function* (options: {
  /** The namespace the stage's relay made. */
  readonly namespace: Alchemy.Input<string>;
  /** The hub's network, reached at `<network>.<domain>`. */
  readonly network: string;
  /** The registry's URL, which the hub's tokens are made for. */
  readonly registry: string;
  /** The registry as deployed, so the trust rule is set once it serves. */
  readonly deployed: Alchemy.Input<string | undefined>;
  /** The relay's iroh URL, e.g. `https://relay.staging.minekube.net/`. */
  readonly relay: string;
}) {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });
  const image = yield* Image.pinned("minekube/minekube-paper", "main").pipe(Effect.orDie);
  // The hub's game, `apps/hub`: a project like anyone's, built by its vite.config.ts into dist/, which goes up as it is.
  const game = yield* Effect.gen(function* () {
    const path = yield* Path.Path;
    const hub = yield* path.fromFileUrl(new URL("../../apps/hub", import.meta.url));
    const { outDir } = yield* Project.build(hub);
    const { manifest, sources } = yield* read(outDir);
    const target = manifest.targets.hub;
    if (target === undefined || target.network !== options.network) return yield* OtherNetwork.make({ configured: target?.network ?? "no network", network: options.network });
    const bundles = Array.flatMap(sources, ({ name, platform, source }) => (deployable(platform) ? [{ name, platform, source } satisfies BundleSource] : []));
    return { selector: registrySelector(target.selector), bundles };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- building the hub at deploy is a build of its own, on the Bun services it brings.
  }).pipe(Effect.provide([BunServices.layer, Digest.layerWebCrypto]), Effect.orDie);
  const namespace = options.namespace;
  const labels = { "app.kubernetes.io/name": "minekube-hub" };

  const account = yield* Kubernetes.Manifest("HubAccount", {
    cluster,
    // An identity only: the network trusts its tokens, the cluster grants it nothing.
    manifest: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "hub", namespace, labels }, automountServiceAccountToken: false },
  });
  yield* Trust({
    registry: options.deployed,
    namespace,
    network: options.network,
    rule: {
      ...yield* Cluster.issuer.pipe(Effect.orDie),
      audience: options.registry,
      subject: Output.interpolate`system:serviceaccount:${account.namespace}:${account.name}`,
      match: "exact",
    },
  });

  // The world, the instance key (the server's identity in the network) and Paper's own state.
  yield* Kubernetes.Manifest("HubData", {
    cluster,
    manifest: {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: { name: "hub-data", namespace, labels },
      spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "5Gi" } } },
    },
  });
  const connector = {
    relays: [options.relay],
    directory: { registry: options.registry },
    join: { network: options.network, token: `${tokenDirectory}/token` },
    labels: { "minekube.com/entry": "true" },
  };
  const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const generatorSettings = yield* json({
    layers: [{ block: "minecraft:bedrock", height: 1 }, { block: "minecraft:stone", height: 2 }, { block: "minecraft:grass_block", height: 1 }],
    biome: "minecraft:plains",
  }).pipe(Effect.orDie);
  const connectorJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(connector).pipe(Effect.orDie);
  const config = {
    "server.properties": Array.join([
      "motd=Minekube hub",
      // Players come through the connector, inside the process; the port only answers the pod itself.
      "server-ip=127.0.0.1",
      "online-mode=true",
      // New Paper servers turn the allowlist on; the hub is open to everyone.
      "white-list=false",
      "max-players=200",
      "level-type=minecraft\\:flat",
      `generator-settings=${generatorSettings}`,
      "generate-structures=false",
      "view-distance=8",
      "simulation-distance=6",
      "",
    ], "\n"),
    "connector.json": `${connectorJson}\n`,
  };
  yield* Kubernetes.Manifest("HubConfig", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "hub-config", namespace, labels }, data: config },
  });
  // The config is mounted by subPath, which the kubelet never updates: a change to it restarts the server.
  const configJson = yield* json(config).pipe(Effect.orDie);
  const revision = (Hash.string(configJson) >>> 0).toString(16);
  yield* Release({ registry: options.deployed, namespace, network: options.network, audience: options.registry, ...game });

  const plugin = "/data/plugins/Minekube";
  const deployment = yield* Kubernetes.Manifest("Hub", {
    cluster,
    manifest: {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "hub", namespace, labels },
      spec: {
        replicas: 1,
        // One server owns the world and the instance key.
        strategy: { type: "Recreate" },
        selector: { matchLabels: labels },
        template: {
          metadata: { labels, annotations: { "minekube.com/config": revision } },
          spec: {
            serviceAccountName: "hub",
            automountServiceAccountToken: false,
            // Time to save the world.
            terminationGracePeriodSeconds: 60,
            securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
            // The plugin folder as the server's user before the config is mounted into it, which would make it root's.
            initContainers: [
              {
                name: "plugin-folder",
                image,
                command: ["mkdir", "-p", plugin],
                volumeMounts: [{ name: "data", mountPath: "/data" }],
                resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "64Mi" } },
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              },
            ],
            containers: [
              {
                name: "paper",
                image,
                env: [
                  { name: "JAVA_TOOL_OPTIONS", value: "-Dcom.mojang.eula.agree=true -XX:MaxRAMPercentage=75" },
                  // The hub is the stage's login server: the registry trusts its service account's token for login codes.
                  { name: "MINEKUBE_REGISTRY", value: options.registry },
                  { name: "MINEKUBE_LOGIN_TOKEN", value: `${tokenDirectory}/token` },
                ],
                volumeMounts: [
                  { name: "data", mountPath: "/data" },
                  { name: "tmp", mountPath: "/tmp" },
                  { name: "config", mountPath: "/data/server.properties", subPath: "server.properties", readOnly: true },
                  { name: "config", mountPath: `${plugin}/connector.json`, subPath: "connector.json", readOnly: true },
                  { name: "registry-token", mountPath: tokenDirectory, readOnly: true },
                ],
                // The node is shared with other workloads.
                resources: { requests: { cpu: "250m", memory: "1536Mi" }, limits: { memory: "2Gi" } },
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              },
            ],
            volumes: [
              { name: "data", persistentVolumeClaim: { claimName: "hub-data" } },
              { name: "tmp", emptyDir: {} },
              { name: "config", configMap: { name: "hub-config" } },
              // The token the network trusts: for the registry's URL only, an hour long, renewed by the kubelet.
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
  return { image, deployment: deployment.name };
});
