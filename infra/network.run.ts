import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Kubernetes from "@alchemy.run/kubernetes";
import * as Alchemy from "alchemy";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import * as Cluster from "./src/Cluster.ts";
import Registry from "@minekube/registry/Registry";
import { Hub } from "./src/Hub.ts";
import { Relay } from "./src/Relay.ts";

/** The zone every stage lives in. */
const zone = "minekube.net";

/** Where a stage's networks are reached, `<network>.<domain>`. */
const domainOf = (stage: string) => {
  // *.minekube.net and *.play.minekube.net are Minekube Connect's; Minekube networks live under g.minekube.net.
  if (stage === "prod") return `g.${zone}`;
  if (stage === "staging") return `staging.${zone}`;
  throw new Error(`No stage "${stage}": deploy staging or prod. Locally the registry runs from apps/registry.`);
};

/** The namespace staging's relay and its accounts live in. */
const namespace = "minekube-staging";

/**
 * Minekube networks: the registry from `apps/registry` at `registry.<domain>` and the DNS that sends players to a
 * relay. Staging also runs the first public relay, in the minekube-prod cluster (`src/Relay.ts`), and the hub at
 * `play.<domain>` (`src/Hub.ts`); prod gets its own.
 * `bun run staging:plan`, then `bun run staging:deploy`. Relays and admins show the registry short-lived tokens of the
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
          const registry = `registry.${domain}`;
          // Prod runs no relay yet: until it does, no token lets anyone act as relay or admin there.
          const operators = stage === "staging" ? yield* Cluster.operators(namespace, `https://${registry}`) : [];
          const operatorsJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(operators).pipe(Effect.orDie);
          return ConfigProvider.fromUnknown({
            MINEKUBE_NETWORK_DOMAIN: domain,
            MINEKUBE_REGISTRY_DOMAIN: registry,
            MINEKUBE_OPERATORS: operatorsJson,
          });
        }),
      ),
    ],
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const domain = domainOf(stage);
    const registry = yield* Registry;
    const dns = Cloudflare.Zone.Zone.lookup({ name: zone });

    if (stage !== "staging") return { registry: registry.url };

    const host = `relay.${domain}`;
    const relay = yield* Relay({
      namespace,
      host,
      domain,
      registry: `https://registry.${domain}`,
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
      registry: `https://registry.${domain}`,
      deployed: registry.url,
      relay: `https://${host}/`,
    });
    return { registry: registry.url, relay: `https://${host}`, image: relay.image, hub: `play.${domain}`, hubImage: hub.image };
  }),
);
