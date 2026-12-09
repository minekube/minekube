import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Kubernetes from "@alchemy.run/kubernetes";
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { ConfigProvider, Effect, Layer, Redacted, Schema } from "effect";
import * as Cluster from "./src/Cluster.ts";
import Api, { BundleBucket } from "@minekube/api/Api";
import * as CloudGames from "./src/CloudGames.ts";
import { NodeAddress } from "./src/NodeAddress.ts";
import { Relay, RelayAccounts } from "./src/Relay.ts";
import * as StateStore from "./src/State.ts";

/** The zone players reach every stage's networks and relays in: addresses and what users put there. */
const zone = "minekube.net";

/** Where a stage's networks are reached, `<network>.<domain>`. */
const domainOf = (stage: string) => {
  // *.minekube.net and *.play.minekube.net are Minekube Connect's; Minekube networks live under g.minekube.net.
  if (stage === "prod") return `g.${zone}`;
  if (stage === "staging") return `staging.${zone}`;
  throw new Error(`No stage "${stage}": deploy staging or prod. Locally the Minekube API runs from apps/platform/api.`);
};

/**
 * Where a stage serves the Minekube API: in minekube.com, the zone of what Minekube operates (the website, the docs,
 * the API), never under the networks' domain.
 */
const apiHostOf = (stage: string) => {
  if (stage === "prod") return "api.minekube.com";
  if (stage === "staging") return "api.staging.minekube.com";
  throw new Error(`No stage "${stage}": deploy staging or prod. Locally the Minekube API runs from apps/platform/api.`);
};

/**
 * The networks whose servers each stage's Cloud Games host runs offline, so `mk client` can join them in tests: never
 * prod's. Which networks a host serves at all, and each one's limits, are their grants (`mk hosts grant`), which it
 * learns from the API. Every server runs in gVisor (`src/CloudGames.ts`).
 */
const cloudGamesOffline: Readonly<Record<string, ReadonlyArray<string>>> = { staging: [] };

/**
 * What each stage's Cloud Games host holds every network together to: the servers it runs at once, their memory, and
 * the volumes of the networks that grant it; it refuses a start past them (`Unschedulable`, which the relay tells
 * players as a full network). The free networks (`freeGrant`) share `free` of it; the rest is kept for admins'
 * grants, which the host says to the API as its capacity, so it refuses an admin's grant past it. The node is shared,
 * and runs much besides.
 */
const cloudGamesCapacity = { instances: 2, memoryMiB: 3072, volumeMiB: 10_240, free: { instances: 1, memoryMiB: 1536, volumeMiB: 6144 } };

/**
 * The free grant of each stage's default host: the API grants Cloud Games' host each account's first network with it,
 * as the network first wants a host, while the free share of the host's volumes (`cloudGamesCapacity.free`) has room
 * for its 2048 MiB. Its servers stop after 10 minutes with no player, whatever the game does, and a join starts them
 * again: sleeping is the free tier's deal. Its egress is limited (`limitedServers`). A stage without free hosting
 * (`freeHosting`) grants nothing on its own; an admin grants a host (`mk hosts grant`).
 */
const freeGrant = { grant: { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 2048, sleepAfterSeconds: 600 }, perAccount: 1 };

/**
 * Whether the API gives free hosting (`MINEKUBE_DEFAULT_HOST`), per stage. Off for a stage's first deploy of Cloud
 * Games' policies: turned on by a deploy after it, once the traffic policy is seen in the cluster (infra/AGENTS.md,
 * "Deploy runbook"). A deploy that turns it on fails unless the cluster's Cilium runs its bandwidth manager: a plan
 * reads its config, the deploy asks its agent (`Cluster.BandwidthChecked`).
 */
const freeHosting: Readonly<Record<string, boolean>> = { staging: false, prod: false };

/**
 * Whether the stage's `mk-admin` is an admin of the API whatever its roles say (the operator role `recovery`), per stage:
 * only for the deploy that gives the stage's admins back, as when the cluster's keys the OIDC rule `MkAdmin` holds are
 * gone (infra/AGENTS.md, "Landing the Alchemy rebuild"). Off otherwise: `mk-admin` is an admin by `MkAdmin`.
 */
const adminRecovery: Readonly<Record<string, boolean>> = {};

/**
 * What a server of a network whose egress is limited gets, every free network's: 2 cores at most, and 10 Mbit/s out
 * to the internet. The web's ports only, besides DNS and the relay, by the traffic policy (`src/CloudGamesPolicies.ts`).
 */
const limitedServers = { cpuMilli: 2000, egressMbit: 10 };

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

/** The same for its limit of login servers' requests for players' networks; staging's keeps the API's own, 4778. */
const prodLoginThrottleNamespace = "4779";

/**
 * Minekube networks: the Minekube API from `apps/platform/api` at `api.minekube.com` (`api.staging.minekube.com` for staging)
 * and the DNS that sends players to a relay. Each stage runs its relay in the minekube-prod cluster (`src/Relay.ts`)
 * in the namespace `minekube-<stage>`, what Minekube gives the hub at `play.<domain>` (`apps/networks/hub/alchemy.run.ts`) and Cloud Games (`src/CloudGames.ts`)
 * in `cloud-games-<stage>`. `bun run staging:plan`, then `bun run staging:deploy`; `network:plan` and `network:deploy`
 * for prod. Relays and admins show the API short-lived tokens of the cluster's service accounts (`src/Cluster.ts`), and
 * the Cloud Games host a key of its own (`Minekube.Host`); no stage has a static token.
 */
export default Alchemy.Stack(
  "minekube-network",
  {
    // Minekube's own resources against the stage's API, as any stack's, with a token of the stage's `mk-admin` minted
    // from the cluster (10 minutes), kept for 5: an operator's, an admin by `MkAdmin` once that exists.
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      Kubernetes.providers(),
      Layer.unwrap(Effect.gen(function* () {
        const stage = yield* Alchemy.Stage;
        const api = `https://${apiHostOf(stage)}`;
        const token = yield* Effect.cachedWithTTL(Cluster.token(namespaceOf(stage), "mk-admin", api).pipe(Effect.map(Redacted.make), Effect.orDie), "5 minutes");
        return Minekube.providers({ api, token });
      })),
    ),
    state: StateStore.state,
    // What the Worker reads, and none of it secret: the stage decides it.
    secrets: ({ stage }) => [
      Alchemy.Secrets.DotEnv(),
      ConfigProvider.layerAdd(
        Effect.gen(function* () {
          const domain = domainOf(stage);
          const api = apiHostOf(stage);
          const operators = yield* Cluster.operators({ namespace: namespaceOf(stage), audience: `https://${api}`, recovery: adminRecovery[stage] === true });
          const operatorsJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(operators).pipe(Effect.orDie);
          // Anyone's code runs on the free grant: only where it is turned on, and the cluster's Cilium is set to hold the
          // servers' bandwidth, as its ConfigMap says (read only); the deploy asks its agent too (`BandwidthChecked`).
          const free = freeHosting[stage] === true;
          if (free && !(yield* Cluster.bandwidthConfigured)) {
            return yield* Effect.die("freeHosting is on, but the cluster's Cilium has no bandwidth manager (infra/AGENTS.md says how to turn it on)");
          }
          // The free tier: this host's free share, which every account's first network gets as long as it has room. A term
          // of this host, as a grant the API gives on its own, and off unless a stage turns it on.
          const defaultHost = { host: CloudGames.hostUserOf(stage), ...freeGrant };
          const defaultHostJson = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(defaultHost).pipe(Effect.orDie);
          return ConfigProvider.fromUnknown({
            MINEKUBE_NETWORK_DOMAIN: domain,
            MINEKUBE_API_DOMAIN: api,
            MINEKUBE_OPERATORS: operatorsJson,
            // Where `mk login` sends players for a code: the hub, the network `play` with the login server role below.
            MINEKUBE_LOGIN_HUB: `play.${domain}`,
            ...(stage === "prod" ? { MINEKUBE_API_THROTTLE_NAMESPACE: prodThrottleNamespace, MINEKUBE_API_LOGIN_THROTTLE_NAMESPACE: prodLoginThrottleNamespace } : {}),
            ...(free ? { MINEKUBE_DEFAULT_HOST: defaultHostJson } : {}),
          });
        }),
      ),
    ],
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    // Said by every plan and deploy while it is on, so it is never left on by mistake.
    if (adminRecovery[stage] === true) {
      yield* Effect.logWarning(`adminRecovery is on for ${stage}: its mk-admin is an admin of the API whatever the roles say. Turn it off in network.run.ts and deploy again once MkAdmin holds the cluster's keys (infra/AGENTS.md)`);
    }
    const domain = domainOf(stage);
    const apiUrl = `https://${apiHostOf(stage)}`;
    // Until the rename the Worker was `Registry`: its script, and with it the Durable Objects' state, stays. The
    // bucket is declared first: what the Worker declares inside would take the former name too, and two resources
    // claiming one former name stop the plan.
    yield* BundleBucket;
    const api = yield* Api.pipe(Alchemy.renamedFrom("Registry"));
    const dns = Cloudflare.Zone.Zone.lookup({ name: zone });
    const accounts = yield* RelayAccounts({ namespace: namespaceOf(stage) });
    // The stage's deploys keep their rights once the API has an admin by role: `mk-admin`'s tokens are an admin of the API
    // by an OIDC rule of its own. Its operator token (`MINEKUBE_OPERATORS`, honored only until an admin by role exists)
    // makes both on the first deploy; from then on the rule is what lets it in.
    const adminRule = yield* Cluster.rule(namespaceOf(stage), "mk-admin", apiUrl).pipe(Effect.orDie);
    const deployer = yield* Minekube.Oidc("MkAdmin", { issuer: adminRule.issuer, audience: apiUrl, subject: adminRule.subject, jwks: adminRule.jwks });
    yield* Minekube.Access("MkAdminIsApiAdmin", { role: "admin", subjects: [deployer.subject] });

    const host = `relay.${domain}`;
    yield* Cluster.BandwidthChecked({ freeHosting: freeHosting[stage] === true });
    // Cloud Games: managed instances of the networks that grant its host, on the same node for now, so each network's
    // ceiling is small: a grant sets it lower, never higher.
    const cloudGames = yield* CloudGames.CloudGames({
      stage,
      api: apiUrl,
      relays: [`https://${host}/`],
      offlineNetworks: cloudGamesOffline[stage] ?? [],
      limits: { instances: 2, memoryMiB: 3072, cpuMilli: 8000, storageMiB: 10_240 },
      capacity: cloudGamesCapacity,
      limited: limitedServers,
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
    // The hub is a network like anyone's (apps/networks/hub/alchemy.run.ts, deployed from there). What Minekube gives it as the
    // operator: Cloud Games' grant, which never sleeps and lets a server of it run always, within the share of the host the
    // free networks leave to admins' grants (`cloudGamesCapacity` less `free`: one server, 1536 MiB, 4096 MiB of volumes),
    // and the login right of its servers, where players get their login codes.
    yield* Minekube.Grant("PlayGrant", {
      network: "play",
      host: cloudGames.host,
      limits: { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 2048, wake: ["onRoute", "manual", "always"] },
    });
    yield* Minekube.Access("PlayUsesCloudGames", { network: "play", role: "uses", subjects: [Minekube.host(CloudGames.hostUserOf(stage))] });
    yield* Minekube.Access("HubLoginServer", { role: "login_server", subjects: [Minekube.serversOf("play")] });
    return { api: api.url, relay: `https://${host}`, image: relay.image, hub: `play.${domain}`, cloudGames: cloudGames.namespace };
  }),
);
