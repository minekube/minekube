import * as Kubernetes from "@alchemy.run/kubernetes";
import { BunServices } from "@effect/platform-bun";
import * as Project from "@minekube/cli/project";
import type { TrustRule } from "@minekube/network/Registry";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Array, Effect, Hash, Path, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import * as Cluster from "./Cluster.ts";
import { kubeconfig } from "./Cluster.ts";
import * as Image from "./Image.ts";

/** Where the projected service account token lies, which the connector shows the Minekube API to join. */
const tokenDirectory = "/var/run/secrets/minekube/api";

class NoApi extends Schema.TaggedError<NoApi, { readonly brand: unique symbol }>()("NoApi", {}) {
  override get message() {
    return "The Minekube API has no URL to set the hub's trust rule at";
  }
}

/**
 * Lets the hub's servers into its network: the network trusts tokens of their service account. Runs when the rule
 * changes (a rotated cluster key included), with a ten-minute token of `mk-admin`, the stage's admin account.
 */
const Trust = Alchemy.Action(
  "HubTrust",
  Effect.fn(function* (input: { readonly api: string | undefined; readonly namespace: string; readonly network: string; readonly rule: TrustRule }) {
    if (input.api === undefined) return yield* NoApi.make({});
    const token = yield* Cluster.token(input.namespace, "mk-admin", input.rule.audience);
    const api = yield* HttpApiClient.make(MinekubeApi, {
      baseUrl: input.api,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    });
    yield* api.admin.trust({ payload: { network: input.network, rule: input.rule } });
    return { network: input.network, subject: input.rule.subject };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- an Alchemy Action runs on its own at deploy: its entry point, with the HTTP client it calls the Minekube API on.
  }, Effect.provide(FetchHttpClient.layer)),
);

class NoMinestom extends Schema.TaggedError<NoMinestom, { readonly brand: unique symbol }>()("NoMinestom", {}) {
  override get message() {
    return "apps/hub/vite.config.ts names no Minestom release, which picks the hub's image";
  }
}

class OtherNetwork extends Schema.TaggedError<OtherNetwork, { readonly brand: unique symbol }>()("OtherNetwork", { configured: Schema.String, network: Schema.String }) {
  override get message() {
    return `apps/hub/vite.config.ts deploys the hub to ${this.configured}, but this stack runs it in ${this.network}`;
  }
}

/**
 * The Minekube hub's server: a network like any other, here one Minestom server with the Minekube runtime
 * (`ghcr.io/minekube/minekube-minestom:<release>`, the image CI publishes from main for the Minestom release
 * `apps/hub/vite.config.ts` names, by digest) and no game of its own: nothing of it is kept but the instance key.
 * Its connector dials out to the relay and joins the network with its service account's projected token, which the
 * network trusts (`Trust`); nothing listens outside the pod. Players reach it at `<network>.<domain>`.
 *
 * The game, `apps/hub`, is not deployed here: it goes up as anyone's does, `mk deploy` from its folder, as a version
 * of the network that the server's connector fetches and the runtime swaps in, players connected (`apps/hub/AGENTS.md`).
 */
export const Hub = Effect.fn(function* (options: {
  /** The namespace the stage's relay made. */
  readonly namespace: Alchemy.Input<string>;
  /** The hub's network, reached at `<network>.<domain>`. */
  readonly network: string;
  /** The Minekube API's URL, which the hub's tokens are made for. */
  readonly api: string;
  /** What the hub's login command passes to `mk login --api`: empty where the API is mk's own default, a short name such as `staging`, else the URL. */
  readonly loginApi: string;
  /** The Minekube API as deployed, so the trust rule is set once it serves. */
  readonly deployed: Alchemy.Input<string | undefined>;
  /** The relay's iroh URL, e.g. `https://relay.staging.minekube.net/`. */
  readonly relay: string;
}) {
  const cluster = Kubernetes.KubeConfig({ path: yield* kubeconfig, architecture: "arm64" });
  // What the server runs is `apps/hub`'s to say: the image of the Minestom release its vite.config.ts names, in the
  // network its target `hub` deploys to.
  const game = yield* Effect.gen(function* () {
    const path = yield* Path.Path;
    const hub = yield* path.fromFileUrl(new URL("../../apps/hub", import.meta.url));
    const { minestom, targets } = yield* Project.config(hub);
    if (minestom === undefined) return yield* NoMinestom.make({});
    const target = targets?.["hub"];
    if (target === undefined || target.network !== options.network) return yield* OtherNetwork.make({ configured: target?.network ?? "no network", network: options.network });
    return { minestom: minestom.version };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- reading the hub's config at deploy runs on the Bun services it brings.
  }).pipe(Effect.provide(BunServices.layer), Effect.orDie);
  const image = yield* Image.pinned("minekube/minekube-minestom", game.minestom).pipe(Effect.orDie);
  const namespace = options.namespace;
  const labels = { "app.kubernetes.io/name": "minekube-hub" };

  const account = yield* Kubernetes.Manifest("HubAccount", {
    cluster,
    // An identity only: the network trusts its tokens, the cluster grants it nothing.
    manifest: { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "hub", namespace, labels }, automountServiceAccountToken: false },
  });
  const trust = yield* Trust({
    api: options.deployed,
    namespace,
    network: options.network,
    rule: {
      ...yield* Cluster.issuer.pipe(Effect.orDie),
      audience: options.api,
      subject: Output.interpolate`system:serviceaccount:${account.namespace}:${account.name}`,
      match: "exact",
    },
  });

  // The instance key, the server's identity in the network, and the game's recordings.
  const data = yield* Kubernetes.Manifest("HubData", {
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
    directory: { api: options.api },
    join: { network: options.network, token: `${tokenDirectory}/token` },
    labels: { "minekube.com/entry": "true" },
  };
  const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const connectorJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(connector).pipe(Effect.orDie);
  const config = {
    // All the Minekube runtime on Minestom reads: the world, the rules and the welcome are the game's.
    "server.properties": Array.join([
      // Players come through the connector, inside the process; the port only answers the pod itself.
      "server-ip=127.0.0.1",
      // Mojang authenticates every player, which the login codes rely on: the relay passes the connection through.
      "online-mode=true",
      "",
    ], "\n"),
    "connector.json": `${connectorJson}\n`,
  };
  const configMap = yield* Kubernetes.Manifest("HubConfig", {
    cluster,
    manifest: { apiVersion: "v1", kind: "ConfigMap", metadata: { name: "hub-config", namespace, labels }, data: config },
  });
  // The config is mounted by subPath, which the kubelet never updates: a change to it restarts the server.
  const configJson = yield* json(config).pipe(Effect.orDie);
  const revision = (Hash.string(configJson) >>> 0).toString(16);

  const runtime = "/data/minekube";
  const deployment = yield* Kubernetes.Manifest("Hub", {
    cluster,
    manifest: {
      apiVersion: "apps/v1",
      kind: "Deployment",
      // Started only once the network trusts the server's account, its volume and its config exist: a server that
      // joins before the trust rule is refused, and falls back to a claim code. Alchemy orders the Deployment after
      // what it references, so it names each of them by its output; the trust rule by an annotation of the
      // Deployment, which no pod sees.
      metadata: { name: "hub", namespace, labels, annotations: { "minekube.com/trusted-subject": trust.subject } },
      spec: {
        replicas: 1,
        // One server owns the instance key.
        strategy: { type: "Recreate" },
        selector: { matchLabels: labels },
        template: {
          metadata: { labels, annotations: { "minekube.com/config": revision } },
          spec: {
            serviceAccountName: account.name,
            automountServiceAccountToken: false,
            // Nothing to save: the world is built from code at every start.
            terminationGracePeriodSeconds: 15,
            securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
            // The runtime's folder as the server's user before the config is mounted into it, which would make it root's.
            initContainers: [
              {
                name: "runtime-folder",
                image,
                command: ["mkdir", "-p", runtime],
                volumeMounts: [{ name: "data", mountPath: "/data" }],
                resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { cpu: "100m", memory: "64Mi" } },
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              },
            ],
            containers: [
              {
                name: "minestom",
                image,
                env: [
                  // Minestom sends entities within 5 chunks unless told more: the hall's board, wordmark and clock are
                  // displays 6 chunks from the arrival (apps/hub/src/Hall.ts).
                  { name: "JAVA_TOOL_OPTIONS", value: "-XX:MaxRAMPercentage=50 -Dminestom.entity-view-distance=8 -Dminestom.accept-transfers=true" },
                  // The hub is the stage's login server: the Minekube API trusts its service account's token for login codes.
                  { name: "MINEKUBE_API", value: options.api },
                  { name: "MINEKUBE_LOGIN_TOKEN", value: `${tokenDirectory}/token` },
                  { name: "MINEKUBE_LOGIN_API", value: options.loginApi },
                ],
                volumeMounts: [
                  { name: "data", mountPath: "/data" },
                  { name: "tmp", mountPath: "/tmp" },
                  { name: "config", mountPath: "/data/server.properties", subPath: "server.properties", readOnly: true },
                  { name: "config", mountPath: `${runtime}/connector.json`, subPath: "connector.json", readOnly: true },
                  { name: "api-token", mountPath: tokenDirectory, readOnly: true },
                ],
                // The node is shared with other workloads, and with another stage's hub. Measured locally with a player on
                // it: about 430 MB resident, 110 MB of heap in use. The heap may take half the limit, the other half is for
                // what GraalJS compiles, its compiler, Netty and the connector. GraalJS compiles on more than one core at
                // start and after a new revision, hence the higher CPU limit than request.
                resources: { requests: { cpu: "100m", memory: "512Mi" }, limits: { cpu: "2", memory: "1536Mi" } },
                securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              },
            ],
            volumes: [
              { name: "data", persistentVolumeClaim: { claimName: data.name } },
              { name: "tmp", emptyDir: {} },
              { name: "config", configMap: { name: configMap.name } },
              // The token the network trusts: for the Minekube API's URL only, an hour long, renewed by the kubelet.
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
