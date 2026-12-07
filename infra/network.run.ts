import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Kubernetes from "@alchemy.run/kubernetes";
import * as Alchemy from "alchemy";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import * as Cluster from "./src/Cluster.ts";
import Api, { BundleBucket } from "@minekube/api/Api";
import * as CloudGames from "./src/CloudGames.ts";
import { Hub } from "./src/Hub.ts";
import { Relay } from "./src/Relay.ts";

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

/** The networks staging's Cloud Games host serves: each granted it (`mk hosts grant`). */
const cloudGamesNetworks: ReadonlyArray<string> = ["s10-paper", "s10-minestom"];
/** Of those, the ones whose servers run offline, so `mk client` can join them in tests. */
const cloudGamesOffline: ReadonlyArray<string> = ["s10-paper", "s10-minestom"];

/** The namespace staging's relay and its accounts live in. */
const namespace = "minekube-staging";

/**
 * Minekube networks: the Minekube API from `apps/api` at `api.minekube.com` (`api.staging.minekube.com` for staging)
 * and the DNS that sends players to a relay. Staging also runs the first public relay, in the minekube-prod cluster
 * (`src/Relay.ts`), and the hub at `play.<domain>` (`src/Hub.ts`); prod gets its own.
 * `bun run staging:plan`, then `bun run staging:deploy`. Relays and admins show the API short-lived tokens of the
 * cluster's service accounts (`src/Cluster.ts`); no stage has a static token.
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
          // Prod runs no relay yet: until it does, no token lets anyone act as relay or admin there.
          const hosts = [{ namespace: CloudGames.hostNamespaceOf(stage), account: CloudGames.hostAccount }];
          const operators = stage === "staging" ? yield* Cluster.operators({ namespace, audience: `https://${api}`, hosts }) : [];
          const operatorsJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(operators).pipe(Effect.orDie);
          return ConfigProvider.fromUnknown({
            MINEKUBE_NETWORK_DOMAIN: domain,
            MINEKUBE_API_DOMAIN: api,
            MINEKUBE_OPERATORS: operatorsJson,
            // The hub (`src/Hub.ts`) is where players get a login code; prod has none yet.
            ...(stage === "staging" ? { MINEKUBE_LOGIN_HUB: `play.${domain}` } : {}),
          });
        }),
      ),
    ],
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const domain = domainOf(stage);
    // Until the rename the Worker was `Registry`: its script, and with it the Durable Objects' state, stays. The
    // bucket is declared first: what the Worker declares inside would take the former name too, and two resources
    // claiming one former name stop the plan.
    yield* BundleBucket;
    const api = yield* Api.pipe(Alchemy.renamedFrom("Registry"));
    const dns = Cloudflare.Zone.Zone.lookup({ name: zone });

    if (stage !== "staging") return { api: api.url };

    const host = `relay.${domain}`;
    const relay = yield* Relay({
      namespace,
      host,
      domain,
      api: `https://${apiHostOf(stage)}`,
      region: "nbg1",
    });
    // The relay holds the node's own ports; the node's address is the cluster's.
    const node = "94.130.229.34";
    // Unproxied: players speak Minecraft to 25565 and connectors TLS to the relay itself.
    yield* Cloudflare.DNS.Record("RelayRecord", { zoneId: dns.zoneId, name: host, type: "A", content: node, ttl: 300, proxied: false });
    yield* Cloudflare.DNS.Record("NetworksRecord", { zoneId: dns.zoneId, name: `*.${domain}`, type: "A", content: node, ttl: 300, proxied: false });
    const hub = yield* Hub({
      namespace: relay.namespace,
      network: "play",
      api: `https://${apiHostOf(stage)}`,
      deployed: api.url,
      relay: `https://${host}/`,
    });
    // Cloud Games: managed instances of the networks that granted its host, on the same node for now, so each
    // network's ceiling is small.
    const cloudGames = yield* CloudGames.CloudGames({
      stage,
      api: `https://${apiHostOf(stage)}`,
      relays: [`https://${host}/`],
      networks: cloudGamesNetworks,
      offlineNetworks: cloudGamesOffline,
      limits: { memoryMiB: 3072, instances: 2, storageMiB: 10_240 },
      relayPorts: [443, 80],
    });
    return { api: api.url, relay: `https://${host}`, image: relay.image, hub: `play.${domain}`, hubImage: hub.image, cloudGames: cloudGames.namespace };
  }),
);
