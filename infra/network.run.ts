import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Kubernetes from "@alchemy.run/kubernetes";
import * as Alchemy from "alchemy";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import * as Cluster from "./src/Cluster.ts";
import Api, { BundleBucket } from "@minekube/api/Api";
import * as CloudGames from "./src/CloudGames.ts";
import { Hub } from "./src/Hub.ts";
import { NodeAddress } from "./src/NodeAddress.ts";
import { Relay, RelayAccounts } from "./src/Relay.ts";

/** The zone players reach every stage's networks and relays in: addresses and what users put there. */
const zone = "minekube.net";

/** Where a stage's networks are reached, `<network>.<domain>`. */
const domainOf = (stage: string) => {
  // *.minekube.net and *.play.minekube.net are Minekube Connect's; Minekube networks live under g.minekube.net.
  if (stage === "prod") return `g.${zone}`;
  if (stage === "staging") return `staging.${zone}`;
  throw new Error(`No stage "${stage}": deploy staging or prod. Locally the Minekube API runs from apps/api.`);
};

/**
 * Where a stage serves the Minekube API: in minekube.com, the zone of what Minekube operates (the website, the docs,
 * the API), never under the networks' domain.
 */
const apiHostOf = (stage: string) => {
  if (stage === "prod") return "api.minekube.com";
  if (stage === "staging") return "api.staging.minekube.com";
  throw new Error(`No stage "${stage}": deploy staging or prod. Locally the Minekube API runs from apps/api.`);
};

/**
 * The networks each stage's Cloud Games host serves: each granted it (`mk hosts grant`). Every server runs in gVisor
 * (`src/CloudGames.ts`); prod serves none yet, until a network is added here.
 */
const cloudGamesNetworks: Readonly<Record<string, ReadonlyArray<string>>> = { staging: [], prod: [] };
/** Of those, the ones whose servers run offline, so `mk client` can join them in tests: never prod's. */
const cloudGamesOffline: Readonly<Record<string, ReadonlyArray<string>>> = { staging: [] };

/** The namespace a stage's relay, hub and their accounts live in. */
const namespaceOf = (stage: string) => `minekube-${stage}`;

/** The cluster's node, which staging and prod share for now: its name and its own public IPv4. */
const node = { name: "worker1-16gb-nbg1", address: "94.130.229.34" };

/**
 * The public IPv4 of the node that a stage's relay holds 25565, 443 and 80 on, and which its DNS names. Two relays
 * cannot share the ports of one address, so each stage has its own: staging the node's, prod a Hetzner Floating IP
 * assigned to the node, which the stack holds on the node's interface (`src/NodeAddress.ts`). A stage without one runs
 * the Minekube API, its accounts and an idle Cloud Games host, and no relay or hub.
 */
const relayAddressOf = (stage: string): string | undefined => {
  if (stage === "staging") return node.address;
  // The Floating IP assigned to the node.
  if (stage === "prod") return "167.233.183.79";
  return undefined;
};

/**
 * The rate limit namespace of prod's Minekube API: Workers of one account that name the same namespace share its
 * counters, and staging's keeps the API's own, 4776.
 */
const prodThrottleNamespace = "4777";

/**
 * Minekube networks: the Minekube API from `apps/api` at `api.minekube.com` (`api.staging.minekube.com` for staging)
 * and the DNS that sends players to a relay. Each stage runs its relay in the minekube-prod cluster (`src/Relay.ts`)
 * in the namespace `minekube-<stage>`, the hub at `play.<domain>` (`src/Hub.ts`) and Cloud Games (`src/CloudGames.ts`)
 * in `cloud-games-<stage>`. `bun run staging:plan`, then `bun run staging:deploy`; `network:plan` and `network:deploy`
 * for prod. Relays and admins show the API short-lived tokens of the cluster's service accounts (`src/Cluster.ts`); no
 * stage has a static token.
 */
export default Alchemy.Stack(
  "minekube-network",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Kubernetes.providers()),
    state: Cloudflare.state(),
    // What the Worker reads, and none of it secret: the stage decides it.
    secrets: ({ stage }) => [
      Alchemy.Secrets.DotEnv(),
      ConfigProvider.layerAdd(
        Effect.gen(function* () {
          const domain = domainOf(stage);
          const api = apiHostOf(stage);
          const hosts = [{ namespace: CloudGames.hostNamespaceOf(stage), account: CloudGames.hostAccount }];
          const operators = yield* Cluster.operators({ namespace: namespaceOf(stage), audience: `https://${api}`, hosts });
          const operatorsJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(operators).pipe(Effect.orDie);
          return ConfigProvider.fromUnknown({
            MINEKUBE_NETWORK_DOMAIN: domain,
            MINEKUBE_API_DOMAIN: api,
            MINEKUBE_OPERATORS: operatorsJson,
            ...(stage === "prod" ? { MINEKUBE_API_THROTTLE_NAMESPACE: prodThrottleNamespace } : {}),
            // The hub (`src/Hub.ts`) is where players get a login code; it runs where the stage has a relay.
            ...(relayAddressOf(stage) === undefined ? {} : { MINEKUBE_LOGIN_HUB: `play.${domain}` }),
          });
        }),
      ),
    ],
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const domain = domainOf(stage);
    const apiUrl = `https://${apiHostOf(stage)}`;
    // Until the rename the Worker was `Registry`: its script, and with it the Durable Objects' state, stays. The
    // bucket is declared first: what the Worker declares inside would take the former name too, and two resources
    // claiming one former name stop the plan.
    yield* BundleBucket;
    const api = yield* Api.pipe(Alchemy.renamedFrom("Registry"));
    const dns = Cloudflare.Zone.Zone.lookup({ name: zone });
    const accounts = yield* RelayAccounts({ namespace: namespaceOf(stage) });

    const host = `relay.${domain}`;
    // Cloud Games: managed instances of the networks that granted its host, on the same node for now, so each
    // network's ceiling is small.
    const cloudGames = yield* CloudGames.CloudGames({
      stage,
      api: apiUrl,
      relays: [`https://${host}/`],
      networks: cloudGamesNetworks[stage] ?? [],
      offlineNetworks: cloudGamesOffline[stage] ?? [],
      limits: { instances: 2, memoryMiB: 3072, cpuMilli: 8000, storageMiB: 10_240 },
      relayPort: 443,
    });

    const address = relayAddressOf(stage);
    if (address === undefined) return { api: api.url, cloudGames: cloudGames.namespace };

    // An address besides the node's own is configured on the node first: `--include NodeAddress` before the relay.
    if (address !== node.address) yield* NodeAddress({ namespace: accounts.namespace, node: node.name, primary: node.address, address });
    const relay = yield* Relay({ namespace: accounts.namespace, node: node.name, address, host, domain, api: apiUrl, region: "nbg1" });
    // Unproxied: players speak Minecraft to 25565 and connectors TLS to the relay itself.
    yield* Cloudflare.DNS.Record("RelayRecord", { zoneId: dns.zoneId, name: host, type: "A", content: address, ttl: 300, proxied: false });
    yield* Cloudflare.DNS.Record("NetworksRecord", { zoneId: dns.zoneId, name: `*.${domain}`, type: "A", content: address, ttl: 300, proxied: false });
    const hub = yield* Hub({
      // mk's releases default to the prod API; staging has a short name.
      loginApi: stage === "prod" ? "" : stage,
      namespace: accounts.namespace,
      network: "play",
      api: apiUrl,
      deployed: api.url,
      relay: `https://${host}/`,
    });
    return { api: api.url, relay: `https://${host}`, image: relay.image, hub: `play.${domain}`, hubImage: hub.image, cloudGames: cloudGames.namespace };
  }),
);
