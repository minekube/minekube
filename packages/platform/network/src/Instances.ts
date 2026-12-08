/**
 * Instances on demand (`docs/cloud-games.md`): one resource, the instance, in two kinds. A *managed* instance has a
 * name, a spec and a desired state, and a host runs it; a *joined* one is a server that joined by itself (an invite,
 * an OIDC rule, a code) and has none of that. Both are listed under the network. Here are the wire records of both,
 * the protocol between the API and the hosts that run managed instances, and the API's groups for them.
 */
import { Array, ErrorReporter, Option, Order, Record, Schema, String } from "effect";
import { dual } from "effect/Function";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { Forbidden, NotFound, TooManyRequests } from "./Errors.ts";
import * as LabelSelector from "./LabelSelector.ts";
import { Labels } from "./LabelSelector.ts";
import { AnyFailReason, BundleDigest, FailReason, GrantableLabels, HostId, Instance, InstanceId, NetworkName, Player, PlatformVersion, Removal } from "./Registry.ts";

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

/**
 * Whether a login routed to a stopped instance wakes it (`onRoute`), or only `set` does (`manual`), or the instance
 * runs always (`always`): it never sleeps, and its host starts it again after a crash. This is what an instance asks
 * for; what it gets is what its network's grant allows (`Grant.wake`, `effectiveWake`), with a `WakeLimited` condition
 * where that is less.
 */
export const Wake = Schema.Literals(["onRoute", "manual", "always"]).annotate({ identifier: "Wake" });
export type Wake = typeof Wake.Type;

/**
 * An instance's priority: where the grants of its host allow fewer instances to run than the network asks, the highest
 * priority runs first, and among equals the oldest; the rest wait (`OverQuota`). A whole number, 0 by default.
 */
export const Priority = Schema.Int.check(Schema.isBetween({ minimum: -1_000_000, maximum: 1_000_000 })).annotate({
  identifier: "Priority",
  description: "Which instances run first when the host's grants allow fewer than the network asks: higher first, ties to the older instance. Default 0.",
});
export type Priority = typeof Priority.Type;

/**
 * Why a running instance is held back: no grant of its host, or one the network does not use (`NoGrant`), a grant that
 * ended (`GrantExpired`), or a grant with room for others first (`OverQuota`). It keeps its desired state, but runs
 * as stopped until the grant allows it again (`docs/cloud-games.md`, "Freigaben und Limits").
 */
export const LimitReason = Schema.Literals(["OverQuota", "NoGrant", "GrantExpired"]).annotate({ identifier: "LimitReason" });
export type LimitReason = typeof LimitReason.Type;

/**
 * What an instance's status says besides its phase, where what it runs with differs from what it asks for: `WakeLimited`
 * (its grant allows it a weaker wake) and the reasons it is held back (`LimitReason`). The API computes them from the
 * grant, so they go away by themselves when the grant allows what the instance asks for.
 */
export const StatusCondition = Schema.Struct({
  type: Schema.Literals(["WakeLimited", "OverQuota", "NoGrant", "GrantExpired"]),
  reason: Schema.String,
}).annotate({ identifier: "StatusCondition" });
export type StatusCondition = typeof StatusCondition.Type;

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

/** The most JVM system properties a spec sets. */
export const maxProperties = 16;

/**
 * A JVM system property's name (`-D<name>=<value>`): a letter first, then letters, digits, `.`, `_` and `-`, at most 64
 * characters. `minekube.` is the runtime's and the hosts' own namespace, never a spec's.
 */
export const PropertyName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u),
  Schema.makeFilter((name: string) => !String.startsWith("minekube.")(name) || "minekube.* system properties are the runtime's and the hosts' own"),
).annotate({ identifier: "PropertyName" });

/** A JVM system property's value: at most 128 characters that need no quoting on a command line. */
export const PropertyValue = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.,:/@+=-]{0,128}$/u)).annotate({ identifier: "PropertyValue" });

const isPropertyName = Schema.is(PropertyName);

/** Every key a property name: a record keyed by `PropertyName` would drop the others instead of refusing them. */
const propertyNames = Schema.makeFilter((properties: { readonly [name: string]: unknown }) => {
  const bad = Array.filter(Record.keys(properties), (name) => !isPropertyName(name));
  return bad.length === 0 || `${Array.join(bad, ", ")}: a system property is a letter, then letters, digits, . _ - (at most 64), and not minekube.*`;
});

/** The most operators a development instance names. */
export const maxDevelopmentOperators = 16;

/**
 * What makes an instance a development instance, as `mk dev` runs it on a developer's machine. Only a dev host grants
 * it (`mk dev`'s): it widens who may do what on the server, so every other host ignores it and says so. A dev host
 * grants each part as far as it can keep it safe: operators by their offline-mode name only where players reach the
 * server from that machine alone, the login server only for the API on that machine, whose admin mk is (its network gets `api#login_server`), the console
 * on loopback only.
 */
export const Development = Schema.Struct({
  operators: Schema.optionalKey(Schema.Array(Player).check(Schema.isMaxLength(maxDevelopmentOperators)).annotate({
    description: `Players who become operators on joining, at most ${maxDevelopmentOperators}: the developer mk is logged in as.`,
  })),
  loginServer: Schema.optionalKey(Schema.Boolean.annotate({
    description: "It is a login server of the API on the host's machine: its network gets the role login_server there, so a game on it gives players codes for mk login.",
  })),
  console: Schema.optionalKey(Schema.Boolean.annotate({ description: "It gets a console on loopback for mk dev's /: RCON for Paper." })),
}).annotate({ identifier: "Development" });
export type Development = typeof Development.Type;

/**
 * What a managed instance runs. A different spec is a new generation: its host replaces the instance. This is the
 * contract between whoever makes an instance (a stack, a bundle, `mk`) and the host that runs it: a host announces
 * what it serves (`Capabilities`) and a network's grant what it allows, and nothing else is negotiated.
 */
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
  /** JVM system properties on any platform, `-D<name>=<value>`; a host keeps its own defaults (`minestom.accept-transfers`) unless a spec sets them. */
  properties: Schema.optionalKey(
    Schema.Record(Schema.String, PropertyValue).check(Schema.isMaxProperties(maxProperties), propertyNames).annotate({
      description: `JVM system properties by name (-D<name>=<value>), at most ${maxProperties}; a value is at most 128 characters without spaces or quotes; none named minekube.*.`,
    }),
  ),
  /** What the project's own code made of its input (`Instance.encode`). Sent to the instance over its control channel only, never to its host. */
  input: Schema.optionalKey(Input.annotate({ description: `The project's own input for the instance as JSON, at most ${maxInputBytes} bytes: only the instance itself gets it.` })),
  /** Seconds from (re)start until Ready, else Failed with `NeverJoined`. Default `defaultStartWithin`. */
  startWithin: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3600 })).annotate({ description: `Seconds from a start until it is Ready, 10 to 3600, else it failed (NeverJoined). Default ${defaultStartWithin}.` }),
  ),
  /** A development instance (`mk dev`'s): granted by a dev host only, ignored by every other. */
  development: Schema.optionalKey(Development.annotate({ description: "A development instance, as mk dev runs it: only a dev host (mk dev's) grants it; every other host ignores it." })),
}).annotate({ identifier: "Spec" });
/** A spec, for the platform `P` when it names one (`Paper.spec` gives a `Spec<"paper">`). */
export type Spec<P extends InstancePlatform = InstancePlatform> = Omit<typeof Spec.Type, "platform"> & { readonly platform: P };

/**
 * The platform version a Minekube release is built for, as each SDK package of the release says it in its package.json
 * (`minekube.platform`): the one `Paper.spec` runs, the one `mk types` generates the platform's types for. The release
 * is the package, so a project's package.json and lockfile are its one declaration, which `mk upgrade` moves.
 */
export const PlatformPin = Schema.Struct({
  version: PlatformVersion,
  /** The build of the version; Paper and Velocity have one, Minestom's releases have none. */
  build: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
}).annotate({ identifier: "PlatformPin" });
export type PlatformPin = typeof PlatformPin.Type;

/** What an SDK package of a Minekube release says of itself: its version, which is the release's, and its platform's pin. */
export interface Release {
  /** The Minekube release: the SDK packages' version, which the runtimes of the same release are compatible with. */
  readonly version: string;
  readonly platform: PlatformPin;
}

/**
 * The package.json of an SDK package as JSON text: its version and the pin under `minekube.platform`. A package without
 * a pin is no release of Minekube.
 */
export const SdkPackage = Schema.fromJsonString(Schema.Struct({
  version: Schema.String,
  minekube: Schema.Struct({ platform: PlatformPin }),
}).annotate({ identifier: "SdkPackage" }));

/** What a platform's `spec` takes: the memory, and what the API's spec has besides the platform and its version. */
export interface SpecOptions {
  readonly memoryMiB: number;
  readonly volumes?: Spec["volumes"];
  readonly properties?: Spec["properties"];
  readonly class?: string;
  /** Another platform version than the release's, one it supports: a host serves the versions it announces (`Capabilities`). */
  readonly version?: string;
}

/**
 * The API's spec of `platform`: the release's platform version unless `options` pins another, `memoryMiB` as its
 * resources, and the rest as it is. `Paper.spec` and `Minestom.spec` are this with their package's release.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a spec from a platform, its release and options: no subject to pipe.
export const specFor = <P extends InstancePlatform>(platform: P, release: Release, options: SpecOptions): Spec<P> => ({
  platform,
  version: options.version ?? release.platform.version,
  resources: { memoryMiB: options.memoryMiB },
  ...(options.class === undefined ? {} : { class: options.class }),
  ...(options.volumes === undefined ? {} : { volumes: options.volumes }),
  ...(options.properties === undefined ? {} : { properties: options.properties }),
});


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
  /**
   * Which instances stay running when the grant shrinks: the higher `priority` keeps running, a tie goes to the older
   * instance. The network sets it; 0 without.
   */
  priority: Schema.Int,
  /**
   * What its status says besides the phase: where what it runs with differs from what it asks for, as the grant allows
   * a weaker wake (`WakeLimited`), or holds it back (`OverQuota`, `NoGrant`, `GrantExpired`). None without.
   */
  conditions: Schema.optionalKey(Schema.Array(StatusCondition)),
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
  /** Only when it creates; `set` changes it. */
  priority: Schema.optionalKey(Priority),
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
  priority: Schema.optionalKey(Priority),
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

/** A managed instance as its host gets it: never its input. */
export const Assigned = Schema.Struct({
  name: InstanceName,
  generation: Schema.Int,
  spec: Spec.mapFields((fields) => {
    const { input: _, ...rest } = fields;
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
  /**
   * The wake modes the grant allows an instance (`onRoute`, `manual` and `always`: `defaultWakes` without it). An
   * instance that asks for another still has it as its spec, but runs with the next weaker one (`effectiveWake`), and
   * says so as a `WakeLimited` condition; when the grant later allows it, it takes effect by itself.
   */
  wake: Schema.optionalKey(Schema.Array(Wake)),
  /**
   * Unix time in milliseconds when the grant ends: from then on the network's instances on the host stop, as with no
   * grant, and run again when the owner writes the next one. None without it: it holds until revoked.
   */
  until: Schema.optionalKey(Schema.Int),
}).annotate({ identifier: "Grant" });
export type Grant = typeof Grant.Type;

/** Whether two grants are the same, every field (the wake modes as a set, as their order says nothing). */
export const sameGrant: {
  (b: Grant): (a: Grant) => boolean;
  (a: Grant, b: Grant): boolean;
} = dual(2, (a: Grant, b: Grant): boolean => {
  const wakes = (grant: Grant) => (grant.wake === undefined ? undefined : Array.join(Array.sort(Array.dedupe(grant.wake), Order.String), ","));
  return a.maxRunning === b.maxRunning && a.maxMemoryMiB === b.maxMemoryMiB && a.maxVolumeMiB === b.maxVolumeMiB && a.maxInstances === b.maxInstances &&
    a.egress === b.egress && a.sleepAfterSeconds === b.sleepAfterSeconds && a.until === b.until && wakes(a) === wakes(b);
});

/** Whether `grant` is in force at `now` (unix ms): it has no end, or the end is ahead. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a predicate of a grant and a time; neither is the subject.
export const inForce = (grant: Grant, now: number): boolean => grant.until === undefined || grant.until > now;

/** The wake modes a grant allows without `Grant.wake`: an instance that runs always is the grant's to give. */
export const defaultWakes: ReadonlyArray<Wake> = ["onRoute", "manual"];

/**
 * The wake mode an instance that asks for `wake` has under `grant`: the one it asks for where the grant allows it, else
 * the next weaker one (`always`, then `onRoute`), `manual` at the last.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a predicate of a wake and a grant; neither is the subject.
export const effectiveWake = (wake: Wake, grant: Grant): Wake => {
  const allowed = grant.wake ?? defaultWakes;
  if (Array.contains(allowed, wake)) return wake;
  return wake === "always" && Array.contains(allowed, "onRoute") ? "onRoute" : "manual";
};

/**
 * The conditions of an instance that asks for `wake` under `grant` (none where there is no grant): the one thing a
 * stack's plan and `mk instances get` show of a limit, and the API computes it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a predicate of a wake and a grant; neither is the subject.
export const conditionsOf = (wake: Wake, grant: Grant | undefined): ReadonlyArray<StatusCondition> => {
  if (grant === undefined) return [];
  const effective = effectiveWake(wake, grant);
  return effective === wake ? [] : [{ type: "WakeLimited", reason: `The network's grant does not allow wake ${wake}: the instance wakes ${effective} until its host's grant allows it (mk hosts grant --wake ${wake})` }];
};

/**
 * A host a network deals with, by one half or both: its grant (what the host's owner offers the network; none while the
 * network uses a host that offers nothing), whether the network uses it (`network#uses@host`, the network's half), what
 * the host said it serves once it did (its `Capabilities`), and whether a socket of it is open now. Instances run
 * only on a host where both halves are there and the grant is in force (`runsOn`).
 */
export const GrantedHost = Schema.Struct({
  host: HostId,
  grant: Schema.optionalKey(Grant),
  uses: Schema.Boolean,
  capabilities: Schema.optionalKey(Capabilities),
  connected: Schema.Boolean,
}).annotate({ identifier: "GrantedHost" });
export type GrantedHost = typeof GrantedHost.Type;

/**
 * The host a network runs new instances on, among `hosts` as the network lists them: the first by id that it uses and
 * whose grant is in force at `now`. v0 has one host per network. The API picks with it, and a stack's plan asks it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- picks among hosts at a time; neither is the subject.
export const runsOn = (hosts: ReadonlyArray<GrantedHost>, now: number): Option.Option<GrantedHost & { readonly grant: Grant }> =>
  Array.head(Array.sort(
    Array.flatMap(hosts, (granted) => (granted.uses && granted.grant !== undefined && inForce(granted.grant, now) ? [{ ...granted, grant: granted.grant }] : [])),
    Order.mapInput(Order.String, (granted: GrantedHost) => granted.host),
  ));

/**
 * Why a host that said what it serves (`capabilities`) does not serve `spec`: its platform version or its class; none
 * when it does, or when it said nothing yet. The API refuses with it (`Unsupported`), and a stack's plan asks the same.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a predicate of a spec and capabilities; neither is the subject.
export const unsupportedBy = (spec: Spec, capabilities: Capabilities | undefined): string | undefined => {
  if (capabilities === undefined) return undefined;
  if (!Array.contains(capabilities.versions[spec.platform] ?? [], spec.version)) return `No host of this network serves ${spec.platform} ${spec.version}`;
  if (spec.class !== undefined && !Array.contains(capabilities.classes, spec.class)) return `No host of this network has the class ${spec.class}`;
  return undefined;
};

/**
 * A network that grants a host, with what it grants; `free` when the API gave it on its own, a default host's free
 * grant. `pending` for a grant the host's owner wrote that the network has not taken: it does not use the host yet
 * (`mk access add uses host:<id>`), so nothing runs on it; the host itself never sees a pending grant.
 */
export const GrantedNetwork = Schema.Struct({
  network: NetworkName,
  grant: Grant,
  free: Schema.optionalKey(Schema.Boolean),
  pending: Schema.optionalKey(Schema.Literal(true)),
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
  /**
   * The hosts that serve the network, with what each grants it and what it serves (`capabilities`) once it said so: what a
   * stack's plan checks an instance against before it applies anything, and what `mk hosts list --network` shows. Whoever
   * reads the network's instances reads it (the roles `deployer` and `allocator`): its owners and admins, its deployers and
   * allocators, the API's admins, and its own servers.
   */
  .add(HttpApiEndpoint.get("hosts", "/v1/networks/:network/hosts", {
    params: { network: NetworkName },
    success: Schema.Array(GrantedHost),
    error: Forbidden,
  }))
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
   * A name destroys the managed instance; a key id takes a joined one out of the network, and answers the join role
   * that let it in if that rule is still there, as it lets the server in again with its next token.
   */
  .add(HttpApiEndpoint.delete("delete", "/v1/networks/:network/instances/:ref", {
    params: at,
    query: { ifGeneration: Schema.optionalKey(IntFromString) },
    success: Removal,
    error: [Conflict, NotFound, Forbidden],
  })) {}

/**
 * The network neither grants the host nor runs an instance on it (403): the host's instances of that network are
 * orphans, to delete. The host acts on this tag only, never on a bare 403, which a proxy in between may answer too.
 */
export class NotGranted extends Schema.TaggedError<NotGranted, { readonly brand: unique symbol }>()("NotGranted", { network: NetworkName }, { httpApiStatus: 403 }) {
  readonly [ErrorReporter.ignore] = true;
}

/**
 * For hosts: a token the host's own key signed (`Hosts.ts`; 401 otherwise), as the network grants it. Refusals are JSON
 * with their tag, as for `InstancesApi`.
 */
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

/**
 * What a host's owner wrote for a network: `applied` once the network took it, which it does only while it uses the
 * host (`network#uses@host`); until then it is the host's offer, kept, and takes effect the moment the network says it
 * uses the host.
 */
export const GrantWritten = Schema.Struct({ applied: Schema.Boolean }).annotate({ identifier: "GrantWritten" });
export type GrantWritten = typeof GrantWritten.Type;

/**
 * A host's grants, written by the host's owner (or an API admin), as the host's half of hosting a network: the network's
 * half is the role `uses` (`AccessApi`). Both are needed for an instance to run (`docs/cloud-games.md`).
 */
export class GrantApi extends HttpApiGroup.make("grant")
  /**
   * 404 `NotFound` for a host nobody made, 403 `Forbidden` for a caller who is neither the host's owner nor an admin of
   * the API, 409 `Conflict` when the grants of the host would add up to more than the capacity it said (`Capacity`), or
   * when a newer change of this grant came at the same time, which stands.
   */
  .add(HttpApiEndpoint.put("grant", "/v1/networks/:network/hosts/:host", {
    params: { network: NetworkName, host: HostId },
    payload: Grant,
    success: GrantWritten,
    error: [Conflict, NotFound, Forbidden],
  }))
  /**
   * 204 only once the network took the grant away: a host can always revoke, whatever runs on it, which stops. 404
   * `NotFound` when it granted the host nothing, 409 `Conflict` when a newer change of this grant came at the same
   * time, which stands.
   */
  .add(HttpApiEndpoint.delete("revoke", "/v1/networks/:network/hosts/:host", {
    params: { network: NetworkName, host: HostId },
    success: HttpApiSchema.NoContent,
    error: [Conflict, NotFound, Forbidden],
  }))
  /** The networks that grant a host, with their grants, as the host itself reads them (`/v1/hosts/self/networks`), and those the network does not use yet (`pending`). */
  .add(HttpApiEndpoint.get("granted", "/v1/hosts/:host/networks", {
    params: { host: HostId },
    success: GrantedNetworks,
    error: [NotFound, Forbidden],
  })) {}
