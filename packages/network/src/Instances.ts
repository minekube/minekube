/**
 * Instances on demand (`docs/cloud-games.md`): one resource, the instance, in two kinds. A *managed* instance has a
 * name, a spec and a desired state, and a host runs it; a *joined* one is a server that joined by itself (an invite,
 * a trust rule, a code) and has none of that. Both are listed under the network. Here are the wire records of both,
 * the protocol between the API and the hosts that run managed instances, and the API's groups for them.
 */
import { Array, ErrorReporter, Option, Record, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { Forbidden, NotFound, TooManyRequests } from "./Errors.ts";
import * as LabelSelector from "./LabelSelector.ts";
import { Labels } from "./LabelSelector.ts";
import { AnyFailReason, BundleDigest, FailReason, GrantableLabels, Instance, InstanceId, NetworkName, Player, PlatformVersion, Removal } from "./Registry.ts";

/** A managed instance's name: a DNS label, at most 63 characters, so never a 64-hex `InstanceId`. */
export const InstanceName = Schema.String.check(Schema.isPattern(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u)).annotate({ identifier: "InstanceName" });
export type InstanceName = typeof InstanceName.Type;

/** Either kind in a path: a name (managed) or a key id (joined). */
export const InstanceRef = Schema.Union([InstanceId, InstanceName]).annotate({ identifier: "InstanceRef" });
export type InstanceRef = typeof InstanceRef.Type;

/** Which server a managed instance runs; independent of `BundlePlatform`, which names what runs bundles. */
export const InstancePlatform = Schema.Literals(["paper", "minestom"]).annotate({ identifier: "InstancePlatform" });
export type InstancePlatform = typeof InstancePlatform.Type;

/** What a managed instance is to be: running, or stopped with its volumes, key and membership kept. */
export const Desired = Schema.Literals(["Running", "Stopped"]).annotate({ identifier: "Desired" });
export type Desired = typeof Desired.Type;

/** Whether a login routed to a stopped instance wakes it (`onRoute`), or only `set` does (`manual`). */
export const Wake = Schema.Literals(["onRoute", "manual"]).annotate({ identifier: "Wake" });
export type Wake = typeof Wake.Type;

/** Where a managed instance is, derived from its desired state, what its host saw and its member; never stored. */
export const Phase = Schema.Literals(["Pending", "Starting", "Joined", "Ready", "Stopping", "Stopped", "Terminating", "Failed"]).annotate({ identifier: "Phase" });
export type Phase = typeof Phase.Type;

/** Why a managed instance failed, or (`HostLost`, while `Pending`) why it waits; a route says it too (`Route.unavailable`). */
export { FailReason } from "./Registry.ts";

/** A named volume, kept by its host until it is deleted on its own; the instances that mount it come and go. */
export const Volume = Schema.Struct({
  name: InstanceName,
  sizeMiB: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 1_048_576 })),
}).annotate({ identifier: "Volume" });
export type Volume = typeof Volume.Type;

/** The most an instance's input may take, encoded as JSON. */
export const maxInputBytes = 64 * 1024;

const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Json));

/** A whole number in a query. */
const IntFromString = Schema.FiniteFromString.check(Schema.isInt());

/** The bytes of `value` as JSON; a value that is no JSON (a cycle) never fits. */
export const jsonBytes = (value: Schema.Json) =>
  Option.match(encodeJson(value), { onNone: () => Number.POSITIVE_INFINITY, onSome: (json) => new TextEncoder().encode(json).length });

/** A kind's input as JSON, at most `maxInputBytes`. */
export const Input = Schema.Json.check(
  Schema.makeFilter((value: Schema.Json) => jsonBytes(value) <= maxInputBytes, { description: `JSON of at most ${maxInputBytes} bytes` }),
).annotate({ identifier: "Input" });

/** Where a host mounts volumes: every mount path lies under it. */
export const volumeRoot = "/data";

/** The most volumes one instance mounts. */
export const maxVolumes = 4;

/** Where a volume is mounted: `/data` or a normalized path under it, without `.` or `..` segments. */
export const MountPath = Schema.String.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^\/data(\/(?!\.\.?(\/|$))[-._A-Za-z0-9]+)*$/u),
).annotate({ identifier: "MountPath" });
export type MountPath = typeof MountPath.Type;

const isMountPath = Schema.is(MountPath);

/** Every key a mount path: a record keyed by `MountPath` would drop the others instead of refusing them. */
const mountPaths = Schema.makeFilter((volumes: { readonly [path: string]: unknown }) => {
  const bad = Array.filter(Record.keys(volumes), (path) => !isMountPath(path));
  return bad.length === 0 || `${Array.join(bad, ", ")}: volumes mount at ${volumeRoot} or a normalized path under it`;
});

/**
 * Seconds a managed instance has from (re)start until it is Ready, unless its spec says otherwise. The slowest start
 * measured on Cloud Games is a new Paper 26.3 server on a new volume whose image is pulled first, about 65 s (80 s
 * with 2 cores a server): this is nearly three times that, and more than the relay holds a player (120 s), so a start
 * that is only slow fails no player it holds, while a server that never joins fails within three minutes.
 */
export const defaultStartWithin = 180;

/** The most operators a development instance names. */
export const maxDevelopmentOperators = 16;

/**
 * What makes an instance a development instance, as `mk dev` runs it on a developer's machine. Only a dev host grants
 * it (`mk dev`'s): it widens who may do what on the server, so every other host ignores it and says so. A dev host
 * grants each part as far as it can keep it safe: operators by their offline-mode name only where players reach the
 * server from that machine alone, the login server only for the API on that machine whose tokens it makes, the console
 * on loopback only.
 */
export const Development = Schema.Struct({
  operators: Schema.optionalKey(Schema.Array(Player).check(Schema.isMaxLength(maxDevelopmentOperators)).annotate({
    description: `Players who become operators on joining, at most ${maxDevelopmentOperators}: the developer mk is logged in as.`,
  })),
  loginServer: Schema.optionalKey(Schema.Boolean.annotate({
    description: "It is the login server of the API on the host's machine: it gets a login token and MINEKUBE_API and MINEKUBE_LOGIN_TOKEN, so a game on it gives players codes for mk login.",
  })),
  console: Schema.optionalKey(Schema.Boolean.annotate({ description: "It gets a console on loopback for mk dev's /: RCON for Paper." })),
}).annotate({ identifier: "Development" });
export type Development = typeof Development.Type;

/** What a managed instance runs. A different spec is a new generation: its host replaces the instance. */
export const Spec = Schema.Struct({
  platform: InstancePlatform.annotate({ description: "The server it runs: paper or minestom." }),
  version: PlatformVersion.annotate({ description: "The platform's version, as an image of it is named: 26.3 for Paper, 2026.12.07a-26.3 for Minestom." }),
  resources: Schema.Struct({
    memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 65_536 })).annotate({ description: "Memory in MiB, 256 to 65536: the server's limit, and what counts against the network's grant." }),
    cpuMilli: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64_000 })).annotate({ description: "CPU in thousandths of a core, 1 to 64000." })),
  }),
  /** A host-defined class (like a StorageClass), which the host announces in its `Capabilities`. */
  class: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(63)).annotate({ description: "A class of the host's, like a storage class: one the network's host offers." })),
  /** Mount path to volume, e.g. `{ "/data": { name: "main", sizeMiB: 5120 } }`; at most `maxVolumes`. */
  volumes: Schema.optionalKey(
    Schema.Record(Schema.String, Volume).check(Schema.isMaxProperties(maxVolumes), mountPaths).annotate({
      description: `Named volumes by mount path, at ${volumeRoot} or under it, at most ${maxVolumes}: they keep the world across stops and new specs.`,
    }),
  ),
  /** The `Instance.define` kind, so a bundle refuses input meant for another kind. */
  definition: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({ description: "The kind it is (Instance.define), so a bundle of another kind refuses its input." })),
  /** Encoded by the kind's schema. Sent to the instance over its control channel only, never to its host. */
  input: Schema.optionalKey(Input.annotate({ description: `The kind's input as JSON, at most ${maxInputBytes} bytes: only the instance itself gets it.` })),
  /** Seconds from (re)start until Ready, else Failed with `NeverJoined`. Default `defaultStartWithin`. */
  startWithin: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })).annotate({ description: `Seconds from a start until it is Ready, 10 to 3600, else it failed (NeverJoined). Default ${defaultStartWithin}.` }),
  ),
  /** A development instance (`mk dev`'s): granted by a dev host only, ignored by every other. */
  development: Schema.optionalKey(Development.annotate({ description: "A development instance, as mk dev runs it: only a dev host (mk dev's) grants it; every other host ignores it." })),
}).annotate({ identifier: "Spec" });
export type Spec = typeof Spec.Type;


/** A managed instance, as the API shows it. */
export const Managed = Schema.TaggedStruct("Managed", {
  name: InstanceName,
  /** Grows with each new spec, and on a create after a delete. */
  generation: Schema.Int,
  /**
   * The network's counter at the last change of anything it shows, its phase and member included: the cursor of
   * long-polls (`after`).
   */
  resourceVersion: Schema.Int,
  /**
   * The network's counter at the last change of what `set` changes (spec, desired state, labels, wake) or its delete,
   * never of its status: for compare-and-set (`Change.ifRevision`).
   */
  revision: Schema.Int,
  spec: Spec,
  labels: Labels,
  desired: Desired,
  wake: Wake,
  phase: Phase,
  /** Why it failed: read leniently, as any text, so a reason newer than the client never breaks it. */
  reason: Schema.optionalKey(AnyFailReason),
  host: Schema.optionalKey(Schema.String),
  /** The member key and how it looks to relays, while one is bound. */
  member: Schema.optionalKey(Instance),
  /** The digests of the bundles its member runs, as it last reported them. */
  bundles: Schema.optionalKey(Schema.Array(BundleDigest)),
}).annotate({ identifier: "Managed" });
export type Managed = typeof Managed.Type;

/** A server that joined the network by itself. */
export const Joined = Schema.TaggedStruct("Joined", {
  member: Instance,
  /** The digests of the bundles it runs, as it last reported them. */
  bundles: Schema.optionalKey(Schema.Array(BundleDigest)),
}).annotate({ identifier: "Joined" });
export type Joined = typeof Joined.Type;

/** Either kind of instance, as `GET /v1/networks/:network/instances` lists them. */
export const InstanceRecord = Schema.Union([Managed, Joined]).annotate({ identifier: "InstanceRecord" });
export type InstanceRecord = typeof InstanceRecord.Type;

/**
 * `GET /v1/networks/:network/instances`: the instances a selector picks, a managed one's spec without its input
 * (`get` has it), and the network's counter when they were read, for the next long-poll's `after`.
 */
export const InstanceList = Schema.Struct({
  resourceVersion: Schema.Int,
  instances: Schema.Array(InstanceRecord),
}).annotate({ identifier: "InstanceList" });
export type InstanceList = typeof InstanceList.Type;

/** `PUT /v1/networks/:network/instances/:name`: creates the instance, or answers it if it has this spec. */
export const EnsureRequest = Schema.Struct({
  spec: Spec,
  /** Only when it creates; `set` changes them. None of the registry's but `minekube.com/entry`. */
  labels: Schema.optionalKey(GrantableLabels.annotate({
    description: "Its labels, which pick the bundles it runs (a deployment's selector); minekube.com/entry=true makes it an entry of the network. None other of minekube.com/.",
  })),
  /** Only when it creates. Default Running; `mk deploy` passes Stopped for fixed instances. */
  initially: Schema.optionalKey(Desired.annotate({ description: "Running or Stopped when it is created. Default Running." })),
  /** Only when it creates. Default `onRoute`. */
  wake: Schema.optionalKey(Wake.annotate({ description: "onRoute: a player's login wakes it when stopped; manual: only a start does. Default onRoute." })),
}).annotate({ identifier: "EnsureRequest" });
export type EnsureRequest = typeof EnsureRequest.Type;

/** `PATCH /v1/networks/:network/instances/:name`: what changes; the rest stays. */
export const Change = Schema.Struct({
  desired: Schema.optionalKey(Desired),
  /** Replaces the labels, which changes the bundles the instance gets. None of the registry's but `minekube.com/entry`. */
  labels: Schema.optionalKey(GrantableLabels),
  /** A new spec is a new generation: the host replaces the instance; volumes stay. */
  spec: Schema.optionalKey(Spec),
  wake: Schema.optionalKey(Wake),
  /** Stop or replace even with players online. */
  force: Schema.optionalKey(Schema.Boolean.annotate({ description: "Stop or replace it even with players on; without it that is refused (Occupied)." })),
  /** Only if the instance is still at this `revision`, else `Conflict`: status that moves meanwhile does not matter. */
  ifRevision: Schema.optionalKey(Schema.Int.annotate({
    description: "Only if the instance is still at this revision (mk instances get shows it), else Conflict: compare-and-set against a change made meanwhile.",
  })),
}).annotate({ identifier: "Change" });
export type Change = typeof Change.Type;

// The host protocol: the API sends desired state over the WebSocket `GET /v1/networks/:network/host`; the host
// writes back over `HostApi`.

/** A managed instance as its host gets it: never its input or kind. */
export const Assigned = Schema.Struct({
  name: InstanceName,
  generation: Schema.Int,
  spec: Spec.mapFields((fields) => {
    const { definition: _, input: __, ...rest } = fields;
    return rest;
  }),
  desired: Schema.Literals(["Running", "Stopped", "Gone"]),
  /**
   * No key is bound for this generation: ask `POST …/enrollments` before starting, unless the host holds a token of
   * this generation that has not run out. Never true while a key is bound, so it never asks a re-key.
   */
  enroll: Schema.Boolean,
  /** The key bound to the instance, the one to re-key (`rekey`) if the instance lost it. */
  member: Schema.optional(InstanceId),
}).annotate({ identifier: "Assigned" });
export type Assigned = typeof Assigned.Type;

/** What the API sends a host: every assigned instance first, then each change. */
export const ToHost = Schema.Union([
  Schema.TaggedStruct("Snapshot", { network: NetworkName, resourceVersion: Schema.Int, instances: Schema.Array(Assigned) }),
  Schema.TaggedStruct("Changed", { resourceVersion: Schema.Int, instance: Assigned }),
], { mode: "oneOf" }).annotate({ identifier: "ToHost" });
export type ToHost = typeof ToHost.Type;

/** The host's first message on each socket: the platform versions and classes it serves. */
export const Capabilities = Schema.TaggedStruct("Capabilities", {
  versions: Schema.Record(InstancePlatform, Schema.Array(PlatformVersion)),
  classes: Schema.Array(Schema.String),
  memorySnapshot: Schema.Boolean,
}).annotate({ identifier: "Capabilities" });
export type Capabilities = typeof Capabilities.Type;

/** What a host saw of a generation of an instance. */
export const Observed = Schema.Struct({
  name: InstanceName,
  generation: Schema.Int,
  state: Schema.Literals(["Starting", "Running", "Stopped", "Gone", "Failed"]),
  reason: Schema.optionalKey(FailReason),
}).annotate({ identifier: "Observed" });
export type Observed = typeof Observed.Type;

/** A one-time token (`mke_…`) that lets one key join as a generation of a managed instance. */
export const Enrollment = Schema.Struct({ token: Schema.String, expiresAt: Schema.Int }).annotate({ identifier: "Enrollment" });
export type Enrollment = typeof Enrollment.Type;

/**
 * The most managed instances a network has, running or not, however its grant reads: each is a record its object
 * reads for every route and list, so their number stays small.
 */
export const instanceCeiling = 500;

/** What a network lets a host run for it. */
export const Grant = Schema.Struct({
  maxRunning: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  maxMemoryMiB: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  maxVolumeMiB: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The most managed instances the network has, running or not (and being deleted); `instanceCeiling` without it. */
  maxInstances: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: instanceCeiling }))),
  /**
   * Where its servers may connect: `limited` without it, which a host keeps to the web's ports and a modest bandwidth,
   * and to less CPU per server, as for anyone's code; `open` for a network an admin trusts. What each means is the host's.
   */
  egress: Schema.optionalKey(Schema.Literals(["limited", "open"])),
  /**
   * Seconds a server of the network may run with no player on it: then the API stops it, whatever its game says, and a
   * player's join starts it again (as its `wake` says). None without it: it runs until stopped.
   */
  sleepAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
}).annotate({ identifier: "Grant" });
export type Grant = typeof Grant.Type;

/** A host a network grants: its grant, and whether a socket of it is open now. */
export const GrantedHost = Schema.Struct({
  host: Schema.String,
  grant: Grant,
  connected: Schema.Boolean,
}).annotate({ identifier: "GrantedHost" });
export type GrantedHost = typeof GrantedHost.Type;

/** A network that grants a host, with what it grants; `free` when the API gave it on its own, a default host's free grant. */
export const GrantedNetwork = Schema.Struct({
  network: NetworkName,
  grant: Grant,
  free: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "GrantedNetwork" });
export type GrantedNetwork = typeof GrantedNetwork.Type;

/**
 * The most the grants of a host may add up to, as the host says it with its read of its networks: servers running at
 * once, memory and volumes. The API refuses a grant past it (409 `Conflict`).
 */
export const Capacity = Schema.Struct({
  maxRunning: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  maxMemoryMiB: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  maxVolumeMiB: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * The volumes, in MiB, the grants the API gives on its own (free) may add up to, each at its `maxVolumeMiB`: past
   * it, the API gives none until one is revoked. None without it: the host holds them to what it has.
   */
  freeVolumeMiB: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
}).annotate({ identifier: "Capacity" });
export type Capacity = typeof Capacity.Type;

/**
 * `GET /v1/hosts/self/networks`: the networks that grant the host, with their grants, the counter of that set when it
 * was read, for the next long-poll's `resourceVersion`, and the capacity the host said last, if it said one. The
 * counter only grows: it starts at the time in milliseconds.
 */
export const GrantedNetworks = Schema.Struct({
  resourceVersion: Schema.Int,
  networks: Schema.Array(GrantedNetwork),
  capacity: Schema.optionalKey(Capacity),
}).annotate({ identifier: "GrantedNetworks" });
export type GrantedNetworks = typeof GrantedNetworks.Type;

// Refusals, as JSON with their tag (`{ "_tag": "OverQuota", "reason": "…" }`), unlike the API's older endpoints: some
// of them share a status (403 for `Forbidden`, `OverQuota` and `NoHost`; Kubernetes refuses past a ResourceQuota with
// it), so a client tells them apart by the tag, never by the status alone.

/** The instance is not as the request expects: another spec, another version, being deleted. */
export class Conflict extends Schema.TaggedError<Conflict, { readonly brand: unique symbol }>()("Conflict", { reason: Schema.String }, { httpApiStatus: 409 }) {
  readonly [ErrorReporter.ignore] = true;
}
/** Players are on the instance: stopping or replacing it needs `force`. */
export class Occupied extends Schema.TaggedError<Occupied, { readonly brand: unique symbol }>()("Occupied", { reason: Schema.String }, { httpApiStatus: 423 }) {
  readonly [ErrorReporter.ignore] = true;
}
/**
 * Which limit of a grant a change would pass (`of`, a field of `Grant` such as `maxVolumeMiB`, or one a newer API
 * has), the grant's `most`, and what the network would take with it (`would`).
 */
export const QuotaLimit = Schema.Struct({
  of: Schema.String,
  most: Schema.Int,
  would: Schema.Int,
}).annotate({ identifier: "QuotaLimit" });
export type QuotaLimit = typeof QuotaLimit.Type;

/** Past what the network's grant allows: which limit, when the API says (`limit`), so a client can say what to change. */
export class OverQuota extends Schema.TaggedError<OverQuota, { readonly brand: unique symbol }>()("OverQuota", {
  reason: Schema.String,
  limit: Schema.optionalKey(QuotaLimit),
}, { httpApiStatus: 403 }) {
  readonly [ErrorReporter.ignore] = true;
}
/**
 * The network has no host for managed instances. `full` when the API would give it its default host for free, but the
 * free networks there hold all the host keeps for them: it gets one once that has room again, or an admin grants one.
 */
export class NoHost extends Schema.TaggedError<NoHost, { readonly brand: unique symbol }>()("NoHost", {
  network: NetworkName,
  reason: Schema.String,
  full: Schema.optionalKey(Schema.Literal(true)),
}, { httpApiStatus: 403 }) {
  readonly [ErrorReporter.ignore] = true;

  override get message() {
    return this.full === true
      ? this.reason
      : `${this.network} has no host for instances yet: an admin grants one (mk hosts grant --network ${this.network} <host> ...)`;
  }
}
/** No host of the network serves this platform version or class. */
export class Unsupported extends Schema.TaggedError<Unsupported, { readonly brand: unique symbol }>()("Unsupported", { reason: Schema.String }, { httpApiStatus: 422 }) {
  readonly [ErrorReporter.ignore] = true;
}

const at = { network: NetworkName, ref: InstanceRef };
/** Only a managed instance's name: a key id names no instance to create or enroll. */
const named = { network: NetworkName, ref: InstanceName };
const selector = { selector: Schema.optionalKey(LabelSelector.FromString) };
const poll = { after: Schema.optionalKey(IntFromString), wait: Schema.optionalKey(IntFromString.check(Schema.isBetween({ minimum: 0, maximum: 25 }))) };

/** For a network's owner or an admin anywhere, and for a member in its own network. */
export class InstancesApi extends HttpApiGroup.make("instances")
  .add(HttpApiEndpoint.put("ensure", "/v1/networks/:network/instances/:ref", {
    params: named,
    payload: EnsureRequest,
    success: Managed,
    error: [Conflict, OverQuota, NoHost, Unsupported, NotFound, Forbidden],
  }))
  /**
   * Long-poll: with `after`, answers once what the instance shows changed past it (a managed one's `resourceVersion`
   * grows with its phase, its member's load and bundles; a joined one by the list's `resourceVersion`), or after
   * `wait` seconds (at most 25).
   */
  .add(HttpApiEndpoint.get("get", "/v1/networks/:network/instances/:ref", {
    params: at,
    query: poll,
    success: InstanceRecord,
    error: [NotFound, Forbidden],
  }))
  /**
   * Long-poll: with `after`, answers once an instance the selector picks changed past it or one it picked left, or
   * after `wait` seconds (at most 25).
   */
  .add(HttpApiEndpoint.get("list", "/v1/networks/:network/instances", {
    params: { network: NetworkName },
    query: { ...selector, ...poll },
    success: InstanceList,
    error: [NotFound, Forbidden],
  }))
  .add(HttpApiEndpoint.patch("set", "/v1/networks/:network/instances/:ref", {
    params: at,
    payload: Change,
    success: Managed,
    error: [Conflict, Occupied, OverQuota, NoHost, Unsupported, NotFound, Forbidden],
  }))
  /**
   * A name destroys the managed instance; a key id takes a joined one out of the network, and answers the trust rule
   * that let it in if that rule is still there, as it lets the server in again with its next token.
   */
  .add(HttpApiEndpoint.delete("delete", "/v1/networks/:network/instances/:ref", {
    params: at,
    query: { ifGeneration: Schema.optionalKey(IntFromString) },
    success: Removal,
    error: [Conflict, NotFound, Forbidden],
  })) {}

/**
 * For hosts: an operator with the role `host` (401 otherwise), as the network grants it. Refusals are JSON with their
 * tag, as for `InstancesApi`.
 */
/**
 * The network neither grants the host nor runs an instance on it (403): the host's instances of that network are
 * orphans, to delete. The host acts on this tag only, never on a bare 403, which a proxy in between may answer too.
 */
export class NotGranted extends Schema.TaggedError<NotGranted, { readonly brand: unique symbol }>()("NotGranted", { network: NetworkName }, { httpApiStatus: 403 }) {
  readonly [ErrorReporter.ignore] = true;
}

export class HostApi extends HttpApiGroup.make("host")
  /**
   * A token for `generation` of the instance, which its key shows to join (`connector.json` `join.token`, a file):
   * one at a time per instance, a new one voids the last, good for 15 minutes and until a key was admitted with it.
   * An instance with a key gets one only as a re-key of that key (`rekey`, its key id, compared and set), as after
   * the instance lost it: that key is out at once. 409 `Conflict` for another generation (wait for its `Changed`), and
   * for an instance with a key, without `rekey` or with another key (its `Assigned.member` names the key); 403 `Forbidden` for
   * an instance this host does not run (deleted, another host's) or a network that no longer grants the host.
   */
  .add(HttpApiEndpoint.post("enroll", "/v1/networks/:network/instances/:ref/enrollments", {
    params: named,
    payload: Schema.Struct({ generation: Schema.Int, rekey: Schema.optional(InstanceId) }),
    success: Enrollment,
    error: [Conflict, Forbidden],
  }))
  /**
   * What the host saw of its instances, in the order it saw it: only the instance's current generation counts, and a
   * deleted instance seen `Gone` is gone for good. 403 `NotGranted` (`{ "_tag": "NotGranted", "network": … }`) for a
   * network that neither grants the host nor has an instance on it: its instances there are orphans.
   */
  .add(HttpApiEndpoint.post("observe", "/v1/networks/:network/observations", {
    params: { network: NetworkName },
    payload: Schema.Array(Observed),
    success: HttpApiSchema.NoContent,
    error: NotGranted,
  }))
  /**
   * The networks that grant the host whose token the request shows, with their grants: the networks it serves, and
   * the limits of each. Long-poll: with `resourceVersion`, answers once the set or a grant in it changed, or after
   * `wait` seconds (at most 25, the default). A host reads only its own: the token's subject is the host. With
   * `maxRunning`, `maxMemoryMiB` and `maxVolumeMiB`, all three, the host says its capacity (`Capacity`), which each
   * read says again; `freeVolumeMiB` with them, the volumes it keeps for free grants. 429 `TooManyRequests` for a
   * host that asks too often.
   */
  .add(HttpApiEndpoint.get("networks", "/v1/hosts/self/networks", {
    query: {
      resourceVersion: Schema.optionalKey(IntFromString),
      wait: Schema.optionalKey(IntFromString.check(Schema.isBetween({ minimum: 0, maximum: 25 }))),
      maxRunning: Schema.optionalKey(IntFromString.check(Schema.isGreaterThanOrEqualTo(0))),
      maxMemoryMiB: Schema.optionalKey(IntFromString.check(Schema.isGreaterThanOrEqualTo(0))),
      maxVolumeMiB: Schema.optionalKey(IntFromString.check(Schema.isGreaterThanOrEqualTo(0))),
      freeVolumeMiB: Schema.optionalKey(IntFromString.check(Schema.isGreaterThanOrEqualTo(0))),
    },
    success: GrantedNetworks,
    error: TooManyRequests,
  })) {}

/** Admins only in v0: which host serves which network, with limits, by network or by host. */
export class GrantApi extends HttpApiGroup.make("grant")
  .add(HttpApiEndpoint.get("hosts", "/v1/networks/:network/hosts", {
    params: { network: NetworkName },
    success: Schema.Array(GrantedHost),
    error: Forbidden,
  }))
  /**
   * 409 `Conflict` when the grants of the host would add up to more than the capacity it said (`Capacity`), or when a
   * newer change of this grant came at the same time, which stands.
   */
  .add(HttpApiEndpoint.put("grant", "/v1/networks/:network/hosts/:host", {
    params: { network: NetworkName, host: Schema.String },
    payload: Grant,
    success: HttpApiSchema.NoContent,
    error: [Conflict, Forbidden],
  }))
  /**
   * 204 only once the network took the grant away; 404 `NotFound` when it granted the host nothing, 409 `Conflict` when
   * a newer change of this grant came at the same time, which stands.
   */
  .add(HttpApiEndpoint.delete("revoke", "/v1/networks/:network/hosts/:host", {
    params: { network: NetworkName, host: Schema.String },
    success: HttpApiSchema.NoContent,
    error: [Conflict, NotFound, Forbidden],
  }))
  /** The networks that grant a host, with their grants, as the host itself reads them (`/v1/hosts/self/networks`). */
  .add(HttpApiEndpoint.get("granted", "/v1/hosts/:host/networks", {
    params: { host: Schema.String },
    success: GrantedNetworks,
    error: Forbidden,
  })) {}
