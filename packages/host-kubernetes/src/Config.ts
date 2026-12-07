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
  /** The networks to serve. */
  networks: Schema.Array(Schema.String),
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
  limits: Schema.Struct({ instances: Schema.Int, memoryMiB: Schema.Int, cpuMilli: Schema.Int, storageMiB: Schema.Int }),
  cpu: Schema.Struct({ requestMilli: Schema.Int, limitMilli: Schema.Int }),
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
