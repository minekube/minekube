/** The Kubernetes host's setup, as a file: what `main.ts` reads and a deploy writes. */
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
  limits: Schema.Struct({ memoryMiB: Schema.Int, instances: Schema.Int, storageMiB: Schema.Int }),
  cpu: Schema.Struct({ requestMilli: Schema.Int, limitMilli: Schema.Int }),
  storageClass: Schema.optionalKey(Schema.String),
  egress: Schema.Struct({
    except: Schema.Array(Schema.String),
    nodePorts: Schema.Array(Schema.Struct({ port: Schema.Int, protocol: Schema.Literals(["TCP", "UDP"]) })),
  }),
}).annotate({ identifier: "HostConfig" });
export type HostConfig = typeof HostConfig.Type;
