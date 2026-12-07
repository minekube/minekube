/** The Kubernetes host's setup, as a file: what `main.ts` reads and a deploy writes. */
import { isIP } from "node:net";
import { Schema } from "effect";

const Versions = Schema.Array(Schema.String);

/** The host's setup, as the file `MINEKUBE_HOST_CONFIG` names holds it. */
export const HostConfig = Schema.Struct({
  /** The Minekube API: the host's sockets and the instances' connectors reach it. */
  api: Schema.String,
  /** The file with the host's token for the API: a projected service-account token for the API's audience. */
  apiTokenFile: Schema.String,
  /** The iroh relays the instances' connectors pick their home relay from. */
  relays: Schema.Array(Schema.String),
  /** The host's service account, which each network's RoleBinding names. */
  serviceAccount: Schema.String,
  /** The ClusterRole the host gets in each network's namespace. */
  instanceRole: Schema.String,
  /** Network namespaces are `<namespacePrefix><network>`. */
  namespacePrefix: Schema.String,
  /** Images are `<images><platform>:<version>`. */
  images: Schema.String,
  versions: Schema.Struct({ paper: Versions, minestom: Versions }),
  acceptEula: Schema.Boolean,
  offlineNetworks: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Every network's ceiling here, however much its grant lets it run: the stage's safety cap. The networks to serve and
   * each one's own limits come from the API, as the networks that grant the host.
   */
  limits: Schema.Struct({ instances: Schema.Int, memoryMiB: Schema.Int, cpuMilli: Schema.Int, storageMiB: Schema.Int }),
  /**
   * What the servers and volumes of every network add up to at most here: servers running at once, their memory, and
   * their volumes. The host holds its starts to it, and says it to the API, which refuses an admin's grant past it.
   */
  capacity: Schema.Struct({
    instances: Schema.Int,
    memoryMiB: Schema.Int,
    volumeMiB: Schema.Int,
    /**
     * The share of it the networks the API grants on its own (free grants) may take together; the rest is kept for
     * the grants of admins, which the host says to the API as its capacity.
     */
    free: Schema.Struct({ instances: Schema.Int, memoryMiB: Schema.Int, volumeMiB: Schema.Int }),
  }),
  /** How many days the volumes of a network that no longer grants the host are kept, in case it grants it again. */
  revokedKeptDays: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  cpu: Schema.Struct({ requestMilli: Schema.Int, limitMilli: Schema.Int }),
  /**
   * What a server of a network whose grant limits its egress (the default) gets: the most CPU it may use, and its egress
   * bandwidth in Mbit/s, which Cilium's bandwidth manager holds it to. The deploy's traffic policy keeps those networks
   * to the web's ports.
   */
  limited: Schema.Struct({ cpuMilli: Schema.Int, egressMbit: Schema.Int }),
  /** The PriorityClass of the servers, which the deploy declares. */
  priorityClassName: Schema.String,
  storageClass: Schema.optionalKey(Schema.String),
  /** The RuntimeClass every server runs in, such as gVisor's, and the memory it adds to a pod; none for the default. */
  runtimeClass: Schema.optionalKey(Schema.Struct({ name: Schema.String, overheadMiB: Schema.Int })),
  /** The DNS servers the servers ask, by IPv4 or IPv6 address, instead of the cluster's; at most 3, as in a pod's. */
  nameservers: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.makeFilter((address: string) => isIP(address) !== 0, { description: "an IPv4 or IPv6 address" }))).check(Schema.isMaxLength(3)),
  ),
}).annotate({ identifier: "HostConfig" });
export type HostConfig = typeof HostConfig.Type;

/** The port of the host's readiness, `GET /readyz`: 503 while the API refuses its token. */
export const statusPort = 8080;
