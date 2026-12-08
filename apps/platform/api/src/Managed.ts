/**
 * Managed instances as pure state (`docs/cloud-games.md`): the `Network` object keeps one slot per name
 * (`managed:<name>`), with its desired state, generation and what its host last saw, and applies these functions in
 * one call each. The phase a slot is in is derived (`phase`), never stored. A managed instance is a fenced seat over
 * the membership of `Membership.ts`, not a second one: at most one key per name and generation, bound by
 * `Network.admit` in the transaction that admits it (`place`, `bind`).
 */
import { defaultStartWithin, inForce, instanceCeiling, Spec as SpecSchema, unsupportedBy } from "@minekube/network/Instances";
import type { Assigned, Capabilities, Change, Desired, EnsureRequest, FailReason, Grant, LimitReason, Managed, Observed, Phase, QuotaLimit, Spec, StatusCondition, Wake } from "@minekube/network/Instances";
import * as LabelSelector from "@minekube/network/LabelSelector";
import { instanceLabel, type Instance, platformLabel, type Unavailable, versionLabel } from "@minekube/network/Registry";
import { Array, DateTime, Effect, Option, Order, Predicate, Record, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { dual } from "effect/Function";
import type { Place } from "./Membership.ts";

/** How long an enrollment token is good for. */
export const enrollFor = 15 * 60_000;

/** How long a network's host may be away before its waiting instances say why (`HostLost`). */
export const hostLostAfter = 60_000;

/** The key bound to a managed instance, by the admission (`epoch`) that admitted it. */
export interface Bound {
  readonly id: string;
  readonly epoch: number;
}

/** A key a change unbound, which the network takes out by `epoch`, and the generation it was bound for. */
export interface Retired extends Bound {
  readonly generation: number;
  /** That generation had no volume, so the key lived and died with its instance. */
  readonly volumeless: boolean;
  /** Unix ms: when the network asks the directory about it again, as the directory was not done with it (`postponed`). */
  readonly askAgainAt?: number;
}

/** The retired keys the network asks the directory about at most at a time (`Network.observe`). */
export const forgetAtOnce = 64;

/** How long a retired key the directory was not done with waits before the network asks about it again. */
export const askAgainAfter = 5 * 60_000;

/** Whether the network asks the directory about the retired key at `now`: unless it waits after a `Pending` answer. */
export const due: {
  (now: number): (retired: Retired) => boolean;
  (retired: Retired, now: number): boolean;
} = dual(2, (retired: Retired, now: number): boolean => (retired.askAgainAt ?? 0) <= now);

/**
 * The retired key once the directory answered it is not done with it (`Pending`) at `now`: asked again only after
 * `askAgainAfter`, so keys it is stuck on never take every place of a scan (`forgetAtOnce`) from the others.
 */
export const postponed: {
  (now: number): (retired: Retired) => Retired;
  (retired: Retired, now: number): Retired;
} = dual(2, (retired: Retired, now: number): Retired => ({ ...retired, askAgainAt: now + askAgainAfter }));

/**
 * An enrollment token as the network keeps it: its digest, for which generation, and until when. Any key may show it
 * until one is admitted with it: that admission binds the key and spends the token in one write (`bind`), so it
 * admits one key at most, and a join that stopped before its admission leaves it to the next key that shows it.
 */
export interface Token {
  readonly digest: string;
  readonly generation: number;
  readonly expiresAt: number;
}

/** The digest of the token `stored` holds, if it holds one; the network indexes it (`enroll:<digest>`). */
export const tokenOf = (stored: Stored | undefined) => (live(stored) ? stored.enroll?.digest : undefined);

/** The slot without its token, as its host lost the grant to run it (`Network.revoke`). */
export const voided = (slot: Slot): Slot => {
  const { enroll: _, ...rest } = slot;
  return rest;
};

/** A managed instance as the network keeps it (`managed:<name>`). */
export interface Slot {
  readonly name: string;
  readonly generation: number;
  /** The network's counter at the slot's last change of any kind, status included: the long-polls' cursor. */
  readonly resourceVersion: number;
  /**
   * The network's counter at the last change of what `set` changes (spec, desired state, labels, wake) or a delete:
   * for compare-and-set (`Change.ifRevision`), which status that moves on its own never breaks.
   */
  readonly revision: number;
  readonly spec: Spec;
  readonly labels: LabelSelector.Labels;
  /**
   * What the host is told, the effective state: `Gone` once deleted, until its host saw it gone (then the slot becomes
   * a `Tombstone`); `Stopped` while it is held back (`limited`), though its network asks `Running` (`asked`).
   */
  readonly desired: Desired | "Gone";
  /** Which instances keep running when the grant shrinks: the higher stays, ties go to the older (`createdAt`). */
  readonly priority: number;
  /** Unix ms: when the instance was created, which a new generation keeps. */
  readonly createdAt: number;
  /**
   * Why the instance is held back although its network asks it to run: its host's grant has no room for it
   * (`OverQuota`), the network has none (or does not use the host: `NoGrant`) or it ended (`GrantExpired`). Then its
   * `desired` is `Stopped`; it runs again by itself when the grant allows it (`limits`). Never with `Stopped` asked.
   */
  readonly limited?: LimitReason;
  readonly wake: Wake;
  readonly host?: string;
  readonly member?: Bound;
  readonly enroll?: Token;
  readonly observed?: Observed;
  /** Unix ms: when this generation or its last change of `desired` began, from which `startWithin` counts. */
  readonly since: number;
  /** Unix ms: when it was first `Ready` since `since` (`shown`). Once it was, it never fails for not joining. */
  readonly readyAt?: number;
  /**
   * How the API last showed it, as the network hashes its record (`shown`): when the record would show
   * otherwise, its phase, member or bundles changed, and the network stamps a new `resourceVersion`.
   */
  readonly shown?: number;
}

/** What is left of a deleted instance once its host saw it gone, so the next one by its name has a later generation. */
export interface Tombstone {
  readonly name: string;
  readonly gone: true;
  readonly generation: number;
  readonly resourceVersion: number;
}

export type Stored = Slot | Tombstone;

/** A volume as the network keeps it (`volume:<name>`): where it lies, its size, and whether a key was bound with it mounted. */
export interface VolumeRecord {
  readonly host: string;
  readonly sizeMiB: number;
  readonly keyBound: boolean;
}

/** The host a network runs new instances on: its id, the network's grant to it, and what it serves, once it said so. */
export interface Hosting {
  readonly host: string;
  readonly grant: Grant;
  readonly capabilities?: Capabilities | undefined;
}

/**
 * A host as the network keeps it (`host:<id>`): the network's grant to it, what it serves once it said so on its
 * socket, and when its socket last opened and closed. Whether a socket is open now is never stored: the network asks
 * the runtime for its sockets, which outlast a restart of the object, where a stored flag would say open after the
 * socket went, and a close the object never heard.
 */
export interface HostRecord {
  readonly grant: Grant;
  readonly capabilities?: Capabilities;
  /** Unix ms: when a socket of it last opened. */
  readonly openedAt?: number;
  /** Unix ms: when a socket of it last closed. */
  readonly closedAt?: number;
}

/**
 * How a host is for `phase`, by its record and whether a socket of it is open now (`open`). Without one, it is away
 * from the later of when one last opened and closed: a socket that went while the object was not running closed
 * no later than that, as far as the network knows.
 */
export const hostSeen: {
  (open: boolean, now: number): (record: HostRecord | undefined) => Seen["host"];
  (record: HostRecord | undefined, open: boolean, now: number): Seen["host"];
} = dual(3, (record: HostRecord | undefined, open: boolean, now: number): Seen["host"] => {
  if (open) return { connected: true, since: now };
  const times = Array.filter([record?.openedAt, record?.closedAt], Predicate.isNotUndefined);
  return Array.isReadonlyArrayNonEmpty(times) ? { connected: false, since: Math.max(...times) } : undefined;
});

/**
 * What the network asks of a slot: what its owner set, which `limited` overrides only for the host. A held-back slot
 * asks to run.
 */
export const asked = (slot: Slot): Desired | "Gone" => (slot.limited === undefined ? slot.desired : "Running");

/** What the instance shows as desired: what its network asks, a deleted one stopped while it terminates (its phase says the rest). */
const askedShown = (slot: Slot): Desired => (slot.desired === "Gone" ? "Stopped" : slot.limited === undefined ? slot.desired : "Running");

/**
 * The host the network runs new instances on, among the hosts it has a grant of and uses (`uses`, the host ids), whose
 * grant is in force at `now`: the first by id. v0 has one host per network, and quotas count across all of them. Without
 * one, `hosting` is `undefined` and `why` says why in words that say what to do.
 */
export const hostingFor: {
  (uses: ReadonlySet<string>, now: number): (hosts: Iterable<readonly [string, HostRecord]>) => { readonly hosting: Hosting | undefined; readonly why: string };
  (hosts: Iterable<readonly [string, HostRecord]>, uses: ReadonlySet<string>, now: number): { readonly hosting: Hosting | undefined; readonly why: string };
} = dual(3, (hosts: Iterable<readonly [string, HostRecord]>, uses: ReadonlySet<string>, now: number): { readonly hosting: Hosting | undefined; readonly why: string } => {
  const byId = Order.mapInput(Order.String, ([id]: readonly [string, HostRecord]) => id);
  const granted = Array.sort(Array.fromIterable(hosts), byId);
  const usable = Array.filter(granted, ([id, record]) => uses.has(id) && inForce(record.grant, now));
  const first = Array.head(usable);
  if (first._tag === "Some") {
    return { hosting: { host: first.value[0], grant: first.value[1].grant, capabilities: first.value[1].capabilities }, why: "" };
  }
  const expired = Array.findFirst(granted, ([id, record]) => uses.has(id) && !inForce(record.grant, now));
  if (expired._tag === "Some") {
    const [id, record] = expired.value;
    return { hosting: undefined, why: `The grant of ${id} ended at ${DateTime.formatIso(DateTime.makeUnsafe(record.grant.until ?? 0))}: its owner writes a new one (mk hosts grant)` };
  }
  if (uses.size > 0) {
    const [id] = Array.sort(Array.fromIterable(uses), Order.String);
    return { hosting: undefined, why: `${id} offers this network no grant yet: the host's owner writes one (mk hosts grant)` };
  }
  return { hosting: undefined, why: "No host runs instances for this network: say which one it uses (mk access add uses host:<id>), and its owner grants it; an account's first network gets the API's default host" };
});

/** Why the instance is held back, in words, as a condition says it. */
export const limitCondition = (slot: Slot): StatusCondition | undefined => {
  switch (slot.limited) {
    case undefined:
      return undefined;
    case "OverQuota":
      return { type: "OverQuota", reason: "The host's grant has no room for it next to instances of higher priority (or older ones of its priority): it runs again once there is" };
    case "NoGrant":
      return { type: "NoGrant", reason: "The host grants this network nothing, or the network does not use the host: it runs again once both do" };
    case "GrantExpired":
      return { type: "GrantExpired", reason: "The host's grant ended: it runs again once its owner writes a new one" };
  }
};

/** The hosts as the plan reads them: their grants, and which the network uses. */
export interface Limiting {
  readonly hosts: ReadonlyMap<string, HostRecord>;
  readonly uses: ReadonlySet<string>;
  readonly now: number;
}

const byRank = Order.combine(
  Order.combine(Order.mapInput(Order.flip(Order.Number), (slot: Slot) => slot.priority), Order.mapInput(Order.Number, (slot: Slot) => slot.createdAt)),
  Order.mapInput(Order.String, (slot: Slot) => slot.name),
);

/**
 * Which instances their hosts' grants hold back, by what each host's record is now: the effective state is the
 * desired one within the grant. Per host, the instances their network asks to run (`asked`) rank by priority (higher
 * first), then age (older first), then name, and the grant takes a strict prefix of them that fits its `maxRunning` and
 * `maxMemoryMiB`; the rest are `OverQuota`. Without a record of the host, or one the network does not use, all are
 * `NoGrant`; with an ended grant, `GrantExpired`. An instance not asked to run, or without a host, is never held back.
 */
export const limits: {
  (limiting: Limiting): (slots: Iterable<Stored>) => ReadonlyMap<string, LimitReason>;
  (slots: Iterable<Stored>, limiting: Limiting): ReadonlyMap<string, LimitReason>;
} = dual(2, (slots: Iterable<Stored>, { hosts, uses, now }: Limiting): ReadonlyMap<string, LimitReason> => {
  const running = Array.filter(Array.fromIterable(slots), (stored): stored is Slot => present(stored) && stored.host !== undefined && asked(stored) === "Running");
  const held = new Map<string, LimitReason>();
  const byHost = Array.groupBy(running, (slot) => slot.host ?? "");
  for (const [host, group] of Record.toEntries(byHost)) {
    const record = hosts.get(host);
    if (record === undefined || !uses.has(host)) {
      for (const slot of group) held.set(slot.name, "NoGrant");
      continue;
    }
    if (!inForce(record.grant, now)) {
      for (const slot of group) held.set(slot.name, "GrantExpired");
      continue;
    }
    let count = 0;
    let memory = 0;
    let full = false;
    for (const slot of Array.sort(group, byRank)) {
      count += 1;
      memory += slot.spec.resources.memoryMiB;
      if (full || count > record.grant.maxRunning || memory > record.grant.maxMemoryMiB) {
        full = true;
        held.set(slot.name, "OverQuota");
      }
    }
  }
  return held;
});

/**
 * The slots whose effective state `plan` (`limits`) changes, as they are to be stored: a slot it holds back becomes
 * `Stopped` with its reason (a changed reason is stored as it is), one it no longer holds back runs again. Each starts
 * its `since` over, as a restart does, and tells its host. `changed` lists only those.
 */
export const limited: {
  (plan: ReadonlyMap<string, LimitReason>, at: At): (slots: Iterable<Stored>) => ReadonlyArray<Slot>;
  (slots: Iterable<Stored>, plan: ReadonlyMap<string, LimitReason>, at: At): ReadonlyArray<Slot>;
} = dual(3, (slots: Iterable<Stored>, plan: ReadonlyMap<string, LimitReason>, at: At): ReadonlyArray<Slot> => {
  const changed: Array<Slot> = [];
  for (const slot of slots) {
    if (!present(slot)) continue;
    const reason = plan.get(slot.name);
    if (reason === slot.limited) continue;
    if (reason === undefined) {
      const { limited: _, ...rest } = slot;
      changed.push({ ...withoutReady(rest), desired: "Running", resourceVersion: at.version, since: at.now });
    } else if (slot.limited !== undefined) {
      changed.push({ ...slot, limited: reason, resourceVersion: at.version });
    } else {
      changed.push({ ...withoutReady(slot), desired: "Stopped", limited: reason, resourceVersion: at.version, since: at.now });
    }
  }
  return changed;
});

/** When the plan changes by time alone: the earliest end of a grant of a host the network uses, still ahead of `now`. */
export const limitsAt = ({ hosts, uses, now }: Limiting): number | undefined => {
  const ends = Array.flatMap(Array.fromIterable(hosts), ([host, record]) => (uses.has(host) && record.grant.until !== undefined && record.grant.until > now ? [record.grant.until] : []));
  return Array.isReadonlyArrayNonEmpty(ends) ? Math.min(...ends) : undefined;
};

/** What the network's other instances take from its grant, and who uses its volumes. */
export interface Usage {
  /** The other managed instances, running or not, and being deleted. */
  readonly instances: number;
  readonly running: number;
  readonly memoryMiB: number;
  readonly volumeMiB: number;
  readonly volumes: ReadonlyMap<string, VolumeRecord & { readonly usedBy?: string | undefined }>;
}

/** What a change happens at: the time, and the network's next `resourceVersion`, which a change stamps. */
export interface At {
  readonly now: number;
  readonly version: number;
}

/** What a change that may start an instance or add a volume is checked against: its host, and what the others take. */
export interface Conditions extends At {
  /** The host the network has for instances; `undefined` when it has none it uses with a grant in force. */
  readonly hosting: Hosting | undefined;
  /** Why it has none, in words that say what to do (`hostingFor`). */
  readonly why: string;
  /** What the network's other instances take (`usage`, without this one). */
  readonly usage: Usage;
}

/** A slot, not a tombstone. */
export const live = (stored: Stored | undefined): stored is Slot => stored !== undefined && !("gone" in stored);

/** A slot that is not being deleted. */
const present = (stored: Stored | undefined): stored is Slot => live(stored) && stored.desired !== "Gone";

const sameSpec = Schema.toEquivalence(SpecSchema);

/** Whether two sets of labels are the same, in any order. */
export const sameLabels: {
  (b: LabelSelector.Labels): (a: LabelSelector.Labels) => boolean;
  (a: LabelSelector.Labels, b: LabelSelector.Labels): boolean;
} = dual(2, (a: LabelSelector.Labels, b: LabelSelector.Labels): boolean =>
  Record.keys(a).length === Record.keys(b).length && Array.every(Record.toEntries(a), ([key, value]) => Record.has(b, key) && b[key] === value));

/**
 * The labels a managed instance is selected by, as its member shows them: its own, its name as `minekube.com/instance`,
 * which the registry adds to the member's view (`Instances.view`), never as a granted label, and the platform and
 * version of its spec (`minekube.com/platform`, `minekube.com/version`), so a selector picks managed and joined
 * instances alike, also before a member reported them.
 */
export const labelsOf = (slot: Slot): LabelSelector.Labels => ({
  ...slot.labels,
  [platformLabel]: slot.spec.platform,
  [versionLabel]: slot.spec.version,
  [instanceLabel]: slot.name,
});

/**
 * Whether nothing of the instance's current generation runs, as far as its host said: it saw it stopped or gone, or
 * has said nothing of this generation yet. An instance that stops or is deleted holds its share of the grant until
 * then; what the host said of an earlier generation never counts for this one.
 */
export const idle = (slot: Slot) => {
  const observed = slot.observed?.generation === slot.generation ? slot.observed : undefined;
  return observed === undefined || observed.state === "Stopped" || observed.state === "Gone";
};

/**
 * What the network's instances other than `except` take, by their slots and the network's volumes: every instance
 * that is to run or still runs counts, and every volume, mounted or not.
 */
export const usage: {
  (volumes: Iterable<readonly [string, VolumeRecord]>, except: string | undefined): (slots: Iterable<Stored>) => Usage;
  (slots: Iterable<Stored>, volumes: Iterable<readonly [string, VolumeRecord]>, except: string | undefined): Usage;
} = dual(3, (slots: Iterable<Stored>, volumes: Iterable<readonly [string, VolumeRecord]>, except: string | undefined): Usage => {
  const others = Array.filter(Array.fromIterable(slots), (stored): stored is Slot => live(stored) && stored.name !== except);
  const running = Array.filter(others, (slot) => slot.desired === "Running" || !idle(slot));
  const users = new Map<string, string>();
  for (const slot of others) for (const volume of Record.values(slot.spec.volumes ?? {})) users.set(volume.name, slot.name);
  const records = Array.fromIterable(volumes);
  return {
    instances: others.length,
    running: running.length,
    memoryMiB: Array.reduce(running, 0, (sum, slot) => sum + slot.spec.resources.memoryMiB),
    volumeMiB: Array.reduce(records, 0, (sum, [, volume]) => sum + volume.sizeMiB),
    volumes: new Map(Array.map(records, ([name, volume]) => [name, { ...volume, usedBy: users.get(name) }] as const)),
  };
});

/** A refusal, with why. */
export interface Refused<Tag extends string> {
  readonly _tag: Tag;
  readonly reason: string;
  /** For `OverQuota`: which limit of the grant, so a client can say what to change. */
  readonly limit?: QuotaLimit;
}
const refuse = <Tag extends string>(_tag: Tag, reason: string, limit?: QuotaLimit): Refused<Tag> => (limit === undefined ? { _tag, reason } : { _tag, reason, limit });

/** Whether the host serves `spec`, as far as it said: a host that said nothing yet fails it later (`Unsupported`). */
export const supported: {
  (capabilities: Capabilities | undefined): (spec: Spec) => Refused<"Unsupported"> | undefined;
  (spec: Spec, capabilities: Capabilities | undefined): Refused<"Unsupported"> | undefined;
} = dual(2, (spec: Spec, capabilities: Capabilities | undefined): Refused<"Unsupported"> | undefined => {
  const reason = unsupportedBy(spec, capabilities);
  return reason === undefined ? undefined : refuse("Unsupported", reason);
});

/** The volumes an instance creates, as `volume:<name>` records. */
export type NewVolumes = ReadonlyArray<readonly [string, VolumeRecord]>;

/**
 * The volumes `spec` names for the instance `name` on `host` that do not exist yet, or why it cannot have them: a
 * volume is mounted once, by one instance at a time, keeps its size, and stays on the host that holds it.
 */
export const volumesFor: {
  (name: string, host: string, usage: Usage): (spec: Spec) => Refused<"Conflict"> | { readonly _tag: "Volumes"; readonly create: NewVolumes };
  (spec: Spec, name: string, host: string, usage: Usage): Refused<"Conflict"> | { readonly _tag: "Volumes"; readonly create: NewVolumes };
} = dual(4, (spec: Spec, name: string, host: string, usage: Usage): Refused<"Conflict"> | { readonly _tag: "Volumes"; readonly create: NewVolumes } => {
  const create: Array<readonly [string, VolumeRecord]> = [];
  const seen = new Set<string>();
  for (const volume of Record.values(spec.volumes ?? {})) {
    if (seen.has(volume.name)) return refuse("Conflict", `The volume ${volume.name} is mounted twice`);
    seen.add(volume.name);
    const existing = usage.volumes.get(volume.name);
    if (existing === undefined) {
      create.push([volume.name, { host, sizeMiB: volume.sizeMiB, keyBound: false }]);
      continue;
    }
    if (existing.usedBy !== undefined && existing.usedBy !== name) return refuse("Conflict", `The volume ${volume.name} is mounted by the instance ${existing.usedBy}`);
    if (existing.host !== host) return refuse("Conflict", `The volume ${volume.name} lies with another host`);
    if (existing.sizeMiB !== volume.sizeMiB) return refuse("Conflict", `The volume ${volume.name} has ${existing.sizeMiB} MiB; volumes keep their size`);
  }
  return { _tag: "Volumes", create };
});

/** Whether `slot`, with the volumes it creates, stays within `grant` next to what the others take (`usage`). */
export const quota: {
  (create: NewVolumes, usage: Usage, grant: Grant): (slot: Slot) => Refused<"OverQuota"> | undefined;
  (slot: Slot, create: NewVolumes, usage: Usage, grant: Grant): Refused<"OverQuota"> | undefined;
} = dual(4, (slot: Slot, create: NewVolumes, usage: Usage, grant: Grant): Refused<"OverQuota"> | undefined => {
  if (slot.desired === "Running") {
    const running = usage.running + 1;
    if (running > grant.maxRunning) {
      return refuse("OverQuota", `This network may run ${grant.maxRunning} instances at once`, { of: "maxRunning", most: grant.maxRunning, would: running });
    }
    const memory = usage.memoryMiB + slot.spec.resources.memoryMiB;
    if (memory > grant.maxMemoryMiB) {
      return refuse("OverQuota", `This network may use ${grant.maxMemoryMiB} MiB of memory at once; this would be ${memory} MiB`, { of: "maxMemoryMiB", most: grant.maxMemoryMiB, would: memory });
    }
  }
  const volumes = usage.volumeMiB + Array.reduce(create, 0, (sum, [, volume]) => sum + volume.sizeMiB);
  if (create.length > 0 && volumes > grant.maxVolumeMiB) {
    return refuse("OverQuota", `This network may keep ${grant.maxVolumeMiB} MiB of volumes; this would be ${volumes} MiB`, { of: "maxVolumeMiB", most: grant.maxVolumeMiB, would: volumes });
  }
  return undefined;
});

/** Players are on the instance's member. */
const occupied = (member: Instance | undefined) => member !== undefined && member.online && member.load.players > 0;

/**
 * The managed instances a login routed by `selector` may go to, or waits for: those to run that it picks. Their
 * time with no player starts over (`sleepStep`), so a player on the way is not taken for none.
 */
export const routedTo: {
  (selector: LabelSelector.LabelSelector): (slots: ReadonlyArray<Slot>) => ReadonlyArray<string>;
  (slots: ReadonlyArray<Slot>, selector: LabelSelector.LabelSelector): ReadonlyArray<string>;
} = dual(2, (slots: ReadonlyArray<Slot>, selector: LabelSelector.LabelSelector): ReadonlyArray<string> => {
  const picks = LabelSelector.matches(selector);
  return Array.map(Array.filter(slots, (slot) => slot.desired === "Running" && picks(labelsOf(slot))), (slot) => slot.name);
});

/**
 * What a report of a managed instance's member does to the time its server has had no player (`since`, unix ms), under
 * its host's grant (`Grant.sleepAfterSeconds`): `Start` it, `Clear` it, `Keep` it as it is, or `Sleep`, stop the
 * instance, once it ran empty that long. It counts only while the instance is to run, a join wakes it (`wakes`: `wake:
 * onRoute` as its grant lets it have it: not `manual`, nor `always`), and its server takes players (`ready`): one with a player, no longer to run, or not taking players,
 * as one that starts again, starts over, so a server's first report once it takes players starts the time anew.
 */
export const sleepStep = (input: {
  readonly since: number | undefined;
  readonly now: number;
  readonly running: boolean;
  readonly wakes: boolean;
  readonly ready: boolean;
  readonly players: number;
  readonly afterSeconds: number | undefined;
}): "Start" | "Clear" | "Keep" | "Sleep" => {
  const counts = input.running && input.wakes && input.ready && input.afterSeconds !== undefined && input.players === 0;
  if (!counts || input.afterSeconds === undefined) return input.since === undefined ? "Keep" : "Clear";
  if (input.since === undefined) return "Start";
  return input.now - input.since >= input.afterSeconds * 1000 ? "Sleep" : "Keep";
};

export type Ensured =
  | { readonly _tag: "Created"; readonly slot: Slot; readonly volumes: NewVolumes }
  | { readonly _tag: "Unchanged"; readonly slot: Slot }
  | (Refused<"Conflict"> & { readonly current?: Slot })
  | Refused<"OverQuota">
  | Refused<"NoHost">
  | Refused<"Unsupported">;

/** The most managed instances `grant` lets a network have: its own limit, never past `instanceCeiling`. */
export const maxInstances = (grant: Grant) => Math.min(grant.maxInstances ?? instanceCeiling, instanceCeiling);

/** Why nothing starts: the network has no host it uses with a grant in force (`hostingFor`). */
const noHost = (why: string) => refuse("NoHost", why);

/**
 * Creates the instance `name`, or answers it if it has this spec. `initially`, `labels` and `wake` apply only when it
 * creates, so a second `ensure` never stops or wakes anything. A different spec, or an instance being deleted, is a
 * `Conflict` with the instance as it is. A create after a delete continues its generations (`before`, a tombstone).
 */
export const ensure: {
  (name: string, request: EnsureRequest, conditions: Conditions): (before: Stored | undefined) => Ensured;
  (before: Stored | undefined, name: string, request: EnsureRequest, conditions: Conditions): Ensured;
} = dual(4, (before: Stored | undefined, name: string, request: EnsureRequest, { now, version, hosting, why, usage }: Conditions): Ensured => {
  if (live(before)) {
    if (before.desired === "Gone") return { ...refuse("Conflict", `The instance ${name} is being deleted`), current: before };
    if (sameSpec(before.spec, request.spec)) return { _tag: "Unchanged", slot: before };
    return { ...refuse("Conflict", `The instance ${name} has another spec; set a new one to replace it`), current: before };
  }
  if (hosting === undefined) return noHost(why);
  const most = maxInstances(hosting.grant);
  if (usage.instances + 1 > most) {
    return refuse("OverQuota", `This network may have ${most} instances, running or not; delete one first`, { of: "maxInstances", most, would: usage.instances + 1 });
  }
  const unsupported = supported(request.spec, hosting.capabilities);
  if (unsupported !== undefined) return unsupported;
  const volumes = volumesFor(request.spec, name, hosting.host, usage);
  if (volumes._tag === "Conflict") return volumes;
  const slot: Slot = {
    name,
    generation: (before?.generation ?? 0) + 1,
    resourceVersion: version,
    revision: version,
    spec: request.spec,
    labels: request.labels ?? {},
    desired: request.initially ?? "Running",
    priority: request.priority ?? 0,
    createdAt: now,
    wake: request.wake ?? "onRoute",
    host: hosting.host,
    since: now,
  };
  const over = quota(slot, volumes.create, usage, hosting.grant);
  if (over !== undefined) return over;
  return { _tag: "Created", slot, volumes: volumes.create };
});

/** The member a change of `slot` unbinds, for its network to take out. */
const retire = (slot: Slot): Retired | undefined =>
  slot.member === undefined ? undefined : { ...slot.member, generation: slot.generation, volumeless: Record.keys(slot.spec.volumes ?? {}).length === 0 };

/** `slot` without its member and token. */
const unbound = (slot: Slot): Slot => {
  const { member: _, enroll: __, ...rest } = slot;
  return rest;
};

/** `slot` as one that was not `Ready` since its start yet. */
const withoutReady = (slot: Slot): Slot => {
  const { readyAt: _, ...rest } = slot;
  return rest;
};

export type Updated =
  | {
    readonly _tag: "Set";
    readonly slot: Slot;
    /** Anything changed, so the network stores the slot and tells its host. */
    readonly changed: boolean;
    readonly retired?: Retired;
    /** The member keeps its key but gets new labels: the network rewrites its membership's labels and tells it (`Welcome`). */
    readonly relabel?: Bound;
    readonly volumes: NewVolumes;
  }
  | Refused<"Conflict">
  | Refused<"Occupied">
  | Refused<"OverQuota">
  | Refused<"NoHost">
  | Refused<"Unsupported">
  | Refused<"NotFound">;

/**
 * Changes what `change` names. A new spec is a new generation, which unbinds the member (`retired`) and its host
 * replaces; stopping or replacing an instance with players on its member (`member`) is `Occupied` without `force`;
 * starting it, or a new spec, must fit the grant.
 */
export const set: {
  (change: Change, member: Instance | undefined, conditions: Conditions): (stored: Stored | undefined) => Updated;
  (stored: Stored | undefined, change: Change, member: Instance | undefined, conditions: Conditions): Updated;
} = dual(4, (stored: Stored | undefined, change: Change, member: Instance | undefined, { now, version, hosting, why, usage }: Conditions): Updated => {
  if (!present(stored)) return refuse("NotFound", "No such instance");
  const slot = stored;
  if (change.ifRevision !== undefined && change.ifRevision !== slot.revision) {
    return refuse("Conflict", `The instance ${slot.name} is at revision ${slot.revision}, not ${change.ifRevision}`);
  }
  const spec = change.spec === undefined || sameSpec(change.spec, slot.spec) ? undefined : change.spec;
  // What the network asks: a held-back instance asks to run, whatever it runs as (`asked`).
  const wanted = asked(slot);
  const desired = change.desired ?? wanted;
  const stopping = slot.desired === "Running" && desired === "Stopped";
  if ((stopping || spec !== undefined) && change.force !== true && occupied(member)) {
    return refuse("Occupied", `Players are on the instance ${slot.name}; force it to ${spec === undefined ? "stop" : "replace"} it`);
  }
  // A held-back instance that is asked to run stays held back: the plan (`limits`) decides when it runs, not a start here.
  const held = slot.limited !== undefined && desired === "Running";
  const starting = !held && desired === "Running" && (slot.desired !== "Running" || spec !== undefined);
  const labels = change.labels ?? slot.labels;
  const wake = change.wake ?? slot.wake;
  const priority = change.priority ?? slot.priority;
  const settled = spec === undefined && desired === wanted && sameLabels(labels, slot.labels) && wake === slot.wake && priority === slot.priority;
  if (settled) return { _tag: "Set", slot, changed: false, volumes: [] };
  let volumes: NewVolumes = [];
  if (spec !== undefined || starting) {
    if (hosting === undefined || (slot.host !== undefined && slot.host !== hosting.host)) return noHost(why);
    if (spec !== undefined) {
      const unsupported = supported(spec, hosting.capabilities);
      if (unsupported !== undefined) return unsupported;
      const needed = volumesFor(spec, slot.name, hosting.host, usage);
      if (needed._tag === "Conflict") return needed;
      volumes = needed.create;
    }
  }
  const retired = spec === undefined ? undefined : retire(slot);
  // Only a change of what the instance runs as restarts it: a new spec, or a start or stop that changes what its host is told.
  const restarts = spec !== undefined || (desired !== slot.desired && !held);
  const kept = spec === undefined ? slot : { ...unbound(slot), spec, generation: slot.generation + 1 };
  const { limited: _held, ...unlimited } = kept;
  const next: Slot = {
    ...(restarts ? withoutReady(held ? kept : unlimited) : held ? kept : unlimited),
    labels,
    desired: held ? slot.desired : desired,
    priority,
    wake,
    resourceVersion: version,
    revision: version,
    since: restarts ? now : slot.since,
  };
  const relabel = retired === undefined && next.member !== undefined && !sameLabels(labels, slot.labels) ? next.member : undefined;
  if (hosting !== undefined && (starting || volumes.length > 0)) {
    // Only what this change adds counts: an instance running already keeps running, however the grant changed.
    const over = quota({ ...next, desired: starting ? "Running" : "Stopped" }, volumes, usage, hosting.grant);
    if (over !== undefined) return over;
  }
  return { _tag: "Set", slot: next, changed: true, volumes, ...(retired === undefined ? {} : { retired }), ...(relabel === undefined ? {} : { relabel }) };
});

export type Removed =
  | { readonly _tag: "Removed"; readonly slot: Slot; readonly changed: boolean; readonly retired?: Retired }
  | Refused<"Conflict">
  | Refused<"NotFound">;

/**
 * Deletes the instance: desired `Gone`, its member unbound at once (`retired`), whatever its host does. The slot
 * stays, `Terminating`, until its host saw it gone (`observe`). `ifGeneration` deletes only that generation.
 */
export const remove: {
  (ifGeneration: number | undefined, at: At): (stored: Stored | undefined) => Removed;
  (stored: Stored | undefined, ifGeneration: number | undefined, at: At): Removed;
} = dual(3, (stored: Stored | undefined, ifGeneration: number | undefined, at: At): Removed => {
  if (!live(stored)) return refuse("NotFound", "No such instance");
  if (ifGeneration !== undefined && ifGeneration !== stored.generation) {
    return refuse("Conflict", `The instance ${stored.name} is at generation ${stored.generation}, not ${ifGeneration}`);
  }
  if (stored.desired === "Gone") return { _tag: "Removed", slot: stored, changed: false };
  const retired = retire(stored);
  return {
    _tag: "Removed",
    slot: { ...withoutReady(unbound(stored)), desired: "Gone", resourceVersion: at.version, revision: at.version, since: at.now },
    changed: true,
    ...(retired === undefined ? {} : { retired }),
  };
});

export type Enrolled =
  | { readonly _tag: "Token"; readonly slot: Slot; readonly expiresAt: number; readonly retired?: Retired }
  | { readonly _tag: "Fenced" }
  | { readonly _tag: "Bound"; readonly member: string }
  | { readonly _tag: "NotAssigned" };

/**
 * The host `host` asks for a token for `generation` of the instance; `digest` is the new token's. It replaces any
 * earlier token of the slot. A slot with a member gets one only as a re-key (`rekey`, the member's key id, compared
 * and set): the member is unbound (`retired`), as after its instance lost its key; `Bound`, with the member, without
 * `rekey` or for another key. A slot without one gets a token either way. `Fenced` for another generation,
 * `NotAssigned` for an instance this host does not run.
 */
export const enroll: {
  (generation: number, host: string, digest: string, at: At, rekey: string | undefined): (stored: Stored | undefined) => Enrolled;
  (stored: Stored | undefined, generation: number, host: string, digest: string, at: At, rekey: string | undefined): Enrolled;
} = dual(6, (stored: Stored | undefined, generation: number, host: string, digest: string, at: At, rekey: string | undefined): Enrolled => {
  if (!present(stored) || stored.host !== host) return { _tag: "NotAssigned" };
  if (stored.generation !== generation) return { _tag: "Fenced" };
  if (stored.member !== undefined && stored.member.id !== rekey) return { _tag: "Bound", member: stored.member.id };
  const retired = retire(stored);
  const expiresAt = at.now + enrollFor;
  return {
    _tag: "Token",
    // A re-key starts the instance over with a new key: it was not Ready with that one yet, and has `startWithin`.
    slot: retired === undefined
      ? { ...unbound(stored), enroll: { digest, generation, expiresAt } }
      : { ...withoutReady(unbound(stored)), enroll: { digest, generation, expiresAt }, resourceVersion: at.version, since: at.now },
    expiresAt,
    ...(retired === undefined ? {} : { retired }),
  };
});

/** The managed instance a key joins as, which `Network.admit` fences: its name, generation and token (digest). */
export interface InstanceGrant {
  readonly name: string;
  readonly generation: number;
  readonly token: string;
}

export type Enrollment =
  | { readonly _tag: "Enrolled"; readonly grant: { readonly labels: LabelSelector.Labels; readonly instance: InstanceGrant } }
  | { readonly _tag: "Unknown" };

/**
 * A key shows the token whose digest is `digest` at `now`: the grant it joins with, which `Network.admit` fences
 * again. `Unknown` for a token of another instance or generation, an expired, replaced or spent one, and for a key
 * bound to another instance now (`bound`, its membership's `instance`): a key holds one instance, so its join stops
 * here, before it moves anything. Changes nothing.
 */
export const enrollment: {
  (digest: string, now: number, bound: string | undefined): (stored: Stored | undefined) => Enrollment;
  (stored: Stored | undefined, digest: string, now: number, bound: string | undefined): Enrollment;
} = dual(4, (stored: Stored | undefined, digest: string, now: number, bound: string | undefined): Enrollment => {
  if (!present(stored)) return { _tag: "Unknown" };
  const token = stored.enroll;
  if (token === undefined || token.digest !== digest || token.generation !== stored.generation || token.expiresAt <= now) return { _tag: "Unknown" };
  if (bound !== undefined && bound !== stored.name) return { _tag: "Unknown" };
  return { _tag: "Enrolled", grant: { labels: stored.labels, instance: { name: stored.name, generation: stored.generation, token: digest } } };
});

/**
 * What `Membership.admission` fences the key `id` by, joining as `instance` at `now`: the slot as the network has it
 * then, with its token only until it runs out, and the instance the key is bound to now (`bound`, its membership's
 * `instance`), if any.
 */
export const place: {
  (instance: InstanceGrant, id: string, bound: string | undefined, now: number): (stored: Stored | undefined) => Place;
  (stored: Stored | undefined, instance: InstanceGrant, id: string, bound: string | undefined, now: number): Place;
} = dual(5, (stored: Stored | undefined, instance: InstanceGrant, id: string, bound: string | undefined, now: number): Place => ({
  id,
  name: instance.name,
  ...(bound === undefined ? {} : { bound }),
  generation: instance.generation,
  token: instance.token,
  now: present(stored)
    ? {
      generation: stored.generation,
      ...(stored.member === undefined ? {} : { member: stored.member.id }),
      ...(stored.enroll === undefined || stored.enroll.expiresAt <= now ? {} : { token: stored.enroll.digest }),
    }
    : undefined,
}));

/**
 * The slot once the network admitted `id` by `epoch` for it (after `place` let it): bound, its token spent. The same
 * transaction writes the membership with `instance`.
 */
export const bind: {
  (id: string, epoch: number, at: At): (slot: Slot) => Slot;
  (slot: Slot, id: string, epoch: number, at: At): Slot;
} = dual(4, (slot: Slot, id: string, epoch: number, at: At): Slot => ({ ...unbound(slot), member: { id, epoch }, resourceVersion: at.version }));

/**
 * The slot once the network let `id` go by `epoch` (`Membership.leave`): no longer bound to it, so its host can enroll
 * a new key. `undefined` when `id` by that admission or an older one is not the slot's member: nothing changes. The
 * network calls it in the transaction that lets the key go, for the instance its membership names.
 */
export const left: {
  (id: string, epoch: number, at: At): (slot: Slot) => Slot | undefined;
  (slot: Slot, id: string, epoch: number, at: At): Slot | undefined;
} = dual(4, (slot: Slot, id: string, epoch: number, at: At): Slot | undefined => {
  if (slot.member === undefined || slot.member.id !== id || slot.member.epoch > epoch) return undefined;
  const { member: _, ...rest } = slot;
  return { ...rest, resourceVersion: at.version };
});

export type Observation = { readonly _tag: "Observed"; readonly stored: Stored } | { readonly _tag: "Unchanged" };

/**
 * What the host `host` saw of the instance. Only its own host's word counts, and only for the current generation. A
 * deleted instance its host saw gone becomes a tombstone.
 */
export const observe: {
  (host: string, observed: Observed, at: At): (stored: Stored | undefined) => Observation;
  (stored: Stored | undefined, host: string, observed: Observed, at: At): Observation;
} = dual(4, (stored: Stored | undefined, host: string, observed: Observed, at: At): Observation => {
  if (!live(stored) || stored.host !== host || observed.generation !== stored.generation) return { _tag: "Unchanged" };
  if (stored.desired === "Gone" && observed.state === "Gone") {
    return { _tag: "Observed", stored: { name: stored.name, gone: true, generation: stored.generation, resourceVersion: at.version } };
  }
  const before = stored.observed;
  if (before !== undefined && before.generation === observed.generation && before.state === observed.state && before.reason === observed.reason) return { _tag: "Unchanged" };
  return { _tag: "Observed", stored: { ...stored, observed, resourceVersion: at.version } };
});

/**
 * Whether the network may forget a key it retired (`left:<id>`, and its pointer in the directory): a key of an
 * instance without volume, whose host saw that generation gone or moved past it, so its token is spent and no
 * instance holds the key any more.
 */
export const forgettable: {
  (retired: Retired): (stored: Stored | undefined) => boolean;
  (stored: Stored | undefined, retired: Retired): boolean;
} = dual(2, (stored: Stored | undefined, retired: Retired): boolean => {
  if (!retired.volumeless) return false;
  if (stored === undefined) return true;
  if (!live(stored)) return stored.generation >= retired.generation;
  const observed = stored.observed;
  return observed !== undefined && (observed.generation > retired.generation || (observed.generation === retired.generation && observed.state === "Gone"));
});

/** The member as the network has it, its bundles and how its host is, for `phase`. */
export interface Seen {
  readonly member: Instance | undefined;
  /** The digests of the bundles the member runs, as it reported them. */
  readonly bundles: ReadonlyArray<string> | undefined;
  /** The digests of the bundles the member should run, by its labels. */
  readonly desired: ReadonlyArray<string>;
  /** The host's socket: whether it is open, and since when it is open or closed. Never seen: `undefined`. */
  readonly host: { readonly connected: boolean; readonly since: number } | undefined;
}

const sameDigests = (reported: ReadonlyArray<string> | undefined, desired: ReadonlyArray<string>) =>
  reported === undefined
    ? desired.length === 0
    : Array.dedupe(reported).length === Array.dedupe(desired).length && Array.every(desired, (digest) => Array.contains(reported, digest));

/** A phase, with why for `Failed` (and `Pending` while its host is away). */
export interface Phased {
  readonly phase: Phase;
  readonly reason?: FailReason;
  /** Besides the phase: `WakeLimited`, where its host's grant allows it a weaker wake than it asks for. */
  readonly conditions?: ReadonlyArray<StatusCondition>;
}

/**
 * Where the instance is, from its desired state, what its host saw and its member. `Ready` is a member online, ready
 * to take players and running the bundles it should; until then it is `Joined` while online. It fails for not
 * joining (`NeverJoined`) only when it was never `Ready` within `startWithin` of its start (`readyAt`): an instance
 * that was keeps its phase through a restart or new bundles. `Stopped` once its host saw nothing run, or never
 * started it. `Failed` stays until a new spec or a delete: it never changes the desired state.
 */
export const phase: {
  (seen: Seen, now: number): (slot: Slot) => Phased;
  (slot: Slot, seen: Seen, now: number): Phased;
} = dual(3, (slot: Slot, seen: Seen, now: number): Phased => {
  const observed = slot.observed?.generation === slot.generation ? slot.observed : undefined;
  if (slot.desired === "Gone") return { phase: "Terminating" };
  if (observed?.state === "Failed") return { phase: "Failed", ...(observed.reason === undefined ? {} : { reason: observed.reason }) };
  const member = seen.member;
  const online = member?.online === true;
  if (slot.desired === "Stopped") return { phase: !online && idle(slot) ? "Stopped" : "Stopping" };
  if (online && member.load.ready && sameDigests(seen.bundles, seen.desired)) return { phase: "Ready" };
  if (slot.readyAt === undefined && now - slot.since > (slot.spec.startWithin ?? defaultStartWithin) * 1000) return { phase: "Failed", reason: "NeverJoined" };
  if (online) return { phase: "Joined" };
  if (seen.host !== undefined && !seen.host.connected && now - seen.host.since >= hostLostAfter) return { phase: "Pending", reason: "HostLost" };
  return { phase: observed?.state === "Starting" || observed?.state === "Running" ? "Starting" : "Pending" };
});

/**
 * Whether the slot must be stored again as the API shows it now (`view`, the network's fingerprint of its record):
 * it shows otherwise than last time, or it is `Ready` for the first time since its start.
 */
export const unshown: {
  (phased: Phased, view: number): (slot: Slot) => boolean;
  (slot: Slot, phased: Phased, view: number): boolean;
} = dual(3, (slot: Slot, phased: Phased, view: number): boolean => slot.shown !== view || (phased.phase === "Ready" && slot.readyAt === undefined));

/**
 * The slot as the API shows it now (`view`), for the network to store with a new `resourceVersion`, so a long-poll
 * hears every change of what `get` and `list` show, as of its phase, its member's load and its bundles; and once it
 * is `Ready` for the first time since its start, so it never fails for not joining after. `undefined` when nothing
 * changes. The network calls it whenever it shows a slot.
 */
export const shown: {
  (phased: Phased, view: number, at: At): (slot: Slot) => Slot | undefined;
  (slot: Slot, phased: Phased, view: number, at: At): Slot | undefined;
} = dual(4, (slot: Slot, phased: Phased, view: number, at: At): Slot | undefined => {
  if (!unshown(slot, phased, view)) return undefined;
  const ready = phased.phase === "Ready" && slot.readyAt === undefined;
  return { ...slot, shown: view, resourceVersion: at.version, ...(ready ? { readyAt: at.now } : {}) };
});

/**
 * `shown` onto the slot as stored now (`current`), for a slot a read found as `read` and showed as `view`: only how it
 * was shown, its `resourceVersion` and `readyAt` change, and only while the slot is as that read found it. A change
 * committed in between (a `set`, a delete, a new key) leaves it alone: the next read shows it as it is then. So a
 * read never writes back what it read over a change.
 */
export const shownSince: {
  (read: Slot, phased: Phased, view: number, at: At): (current: Stored | undefined) => Slot | undefined;
  (current: Stored | undefined, read: Slot, phased: Phased, view: number, at: At): Slot | undefined;
} = dual(5, (current: Stored | undefined, read: Slot, phased: Phased, view: number, at: At): Slot | undefined => {
  if (!live(current) || current.resourceVersion !== read.resourceVersion) return undefined;
  return shown(current, phased, view, at);
});

/**
 * When the phase of the slot may change by time alone, as nothing else happens: it fails for not joining
 * (`NeverJoined`), or its host is lost (`HostLost`). `undefined` when no such time lies ahead. A long-poll looks
 * again then, as no write wakes it.
 */
export const changesAt: {
  (seen: Seen, now: number): (slot: Slot) => number | undefined;
  (slot: Slot, seen: Seen, now: number): number | undefined;
} = dual(3, (slot: Slot, seen: Seen, now: number): number | undefined => {
  const observed = slot.observed?.generation === slot.generation ? slot.observed : undefined;
  if (slot.desired !== "Running" || observed?.state === "Failed") return undefined;
  const times = Array.filter([
    slot.readyAt === undefined ? slot.since + (slot.spec.startWithin ?? defaultStartWithin) * 1000 + 1 : undefined,
    seen.host !== undefined && !seen.host.connected ? seen.host.since + hostLostAfter : undefined,
  ], (time): time is number => time !== undefined && time > now);
  return Array.isReadonlyArrayNonEmpty(times) ? Math.min(...times) : undefined;
});

/** The instance as the API shows it, in its phase, with its member. */
export const view: {
  (phased: Phased, member: Instance | undefined): (slot: Slot) => Managed;
  (slot: Slot, phased: Phased, member: Instance | undefined): Managed;
} = dual(3, (slot: Slot, phased: Phased, member: Instance | undefined): Managed => ({
  _tag: "Managed",
  name: slot.name,
  generation: slot.generation,
  resourceVersion: slot.resourceVersion,
  revision: slot.revision,
  spec: slot.spec,
  labels: slot.labels,
  // A deleted one shows stopped while it terminates: its phase says the rest. A held-back one still asks to run (`asked`).
  desired: askedShown(slot),
  priority: slot.priority,
  wake: slot.wake,
  phase: phased.phase,
  ...(phased.reason === undefined ? {} : { reason: phased.reason }),
  ...(phased.conditions === undefined || phased.conditions.length === 0 ? {} : { conditions: phased.conditions }),
  ...(slot.host === undefined ? {} : { host: slot.host }),
  ...(member === undefined ? {} : { member }),
}));

/** The instance as its host gets it: without its input, whether it needs a token to start, and its key. */
export const assigned = (slot: Slot): Assigned => {
  const { input: _, ...spec } = slot.spec;
  return {
    name: slot.name,
    generation: slot.generation,
    spec,
    desired: slot.desired,
    enroll: slot.desired !== "Gone" && slot.member === undefined,
    ...(slot.member === undefined ? {} : { member: slot.member.id }),
  };
};

/**
 * Where a login routed by `selector` goes, among the network's online members and its managed instances (with their
 * phases): nowhere new when an online member or a `Ready` instance matches, as the route has it already; `coming`
 * when a matching instance is on its way (`Pending`, `Starting`, `Joined`), so the relay holds the player; else
 * `wake`, the first stopped one by name that wakes on route. The network wakes it through `set` with
 * `{ desired: "Running" }`, which checks the grant: when `set` refuses, nothing wakes and the route is not starting.
 */
export const routeWake: {
  (members: ReadonlyArray<Instance>, selector: LabelSelector.LabelSelector): (slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>) => { readonly coming: boolean; readonly wake: Slot | undefined };
  (slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>, members: ReadonlyArray<Instance>, selector: LabelSelector.LabelSelector): { readonly coming: boolean; readonly wake: Slot | undefined };
} = dual(3, (
  slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>,
  members: ReadonlyArray<Instance>,
  selector: LabelSelector.LabelSelector,
): { readonly coming: boolean; readonly wake: Slot | undefined } => {
  const picks = LabelSelector.matches(selector);
  if (Array.some(members, (member) => member.online && picks(member.labels))) return { coming: false, wake: undefined };
  const matching = Array.filter(slots, ({ slot }) => slot.desired !== "Gone" && picks(labelsOf(slot)));
  if (Array.some(matching, ({ phase }) => phase === "Ready")) return { coming: false, wake: undefined };
  const onTheWay = (phase: Phase) => phase === "Pending" || phase === "Starting" || phase === "Joined";
  if (Array.some(matching, ({ slot, phase }) => slot.desired === "Running" && onTheWay(phase))) return { coming: true, wake: undefined };
  const sleeping = Array.sort(
    Array.filter(Array.map(matching, ({ slot }) => slot), (slot) => slot.desired === "Stopped" && slot.limited === undefined && slot.wake !== "manual"),
    Order.mapInput(Order.String, (slot: Slot) => slot.name),
  );
  return { coming: false, wake: sleeping[0] };
});

/** An enrollment token starts with this, so a join tells it from an invite. */
export const tokenPrefix = "mke_";

const base32Alphabet = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32, lowercase and without padding: safe in a file name, a Kubernetes Secret and a URL. */
export const base32 = (bytes: Uint8Array) => {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    // At most 12 bits are pending: 4 left over and the new byte.
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      out += base32Alphabet[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += base32Alphabet[(buffer << (5 - bits)) & 31];
  return out;
};

/** A new enrollment token: `mke_` and 32 random bytes. The network keeps only its digest. */
export const newToken = Effect.map(Effect.flatMap(SecureRandom.SecureRandom, (random) => random.randomBytes(32)), (bytes) => `${tokenPrefix}${base32(bytes)}`);

/**
 * Why a route that leads players nowhere and starts nothing leaves them there (`Route.unavailable`): the refusal that
 * keeps the instance it would wake asleep (`refused`), else the reason the first instance by name it picks that should
 * run failed. `undefined` when neither says.
 */
export const unavailable: {
  (selector: LabelSelector.LabelSelector, refused: "OverQuota" | "NoHost" | undefined): (slots: ReadonlyArray<{ readonly slot: Slot; readonly phased: Phased }>) => Unavailable | undefined;
  (slots: ReadonlyArray<{ readonly slot: Slot; readonly phased: Phased }>, selector: LabelSelector.LabelSelector, refused: "OverQuota" | "NoHost" | undefined): Unavailable | undefined;
} = dual(3, (
  slots: ReadonlyArray<{ readonly slot: Slot; readonly phased: Phased }>,
  selector: LabelSelector.LabelSelector,
  refused: "OverQuota" | "NoHost" | undefined,
): Unavailable | undefined => {
  if (refused !== undefined) return refused;
  const picks = LabelSelector.matches(selector);
  const failed = Array.sort(
    Array.filter(slots, ({ slot, phased }) => slot.desired === "Running" && phased.phase === "Failed" && picks(labelsOf(slot))),
    Order.mapInput(Order.String, ({ slot }: { readonly slot: Slot }) => slot.name),
  );
  return Option.getOrUndefined(Option.flatMapNullishOr(Array.head(failed), ({ phased }) => phased.reason));
});

/** A member as a route sees it: how it looks to relays, and the name of the managed instance it is the key of, if any. */
export interface RouteMember {
  readonly instance: Instance;
  readonly managed?: string | undefined;
}

/** Where a login routed by `selector` goes (`routed`): the instances to try, and what it wakes or waits for. */
export interface Routed {
  readonly instances: ReadonlyArray<Instance>;
  readonly coming: boolean;
  readonly wake: Slot | undefined;
}

/**
 * The members a player may be sent to: every one that joined by itself, and a managed instance's member only once its
 * instance is `Ready` (it runs the bundles it should, and takes players), so a player never lands on one that is still
 * starting, stopping or being deleted. Routes and `select` both go by it.
 */
export const eligible: {
  (slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>): (members: ReadonlyArray<RouteMember>) => ReadonlyArray<Instance>;
  (members: ReadonlyArray<RouteMember>, slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>): ReadonlyArray<Instance>;
} = dual(2, (members: ReadonlyArray<RouteMember>, slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>): ReadonlyArray<Instance> => {
  const ready = new Set(Array.flatMap(slots, ({ slot, phase }) => (phase === "Ready" ? [slot.name] : [])));
  return Array.flatMap(members, ({ instance, managed }) => (managed === undefined || ready.has(managed) ? [instance] : []));
});

/**
 * Where a login routed by `selector` goes: the online members it picks, of which a managed instance's member counts
 * only once its instance is `Ready` (it runs the bundles it should, and takes players), so a player never lands on one
 * that is still starting; and, among the managed instances (with their phases), whether one is on its way or which one
 * to wake (`routeWake`).
 */
export const routed: {
  (slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>, selector: LabelSelector.LabelSelector): (members: ReadonlyArray<RouteMember>) => Routed;
  (members: ReadonlyArray<RouteMember>, slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>, selector: LabelSelector.LabelSelector): Routed;
} = dual(3, (
  members: ReadonlyArray<RouteMember>,
  slots: ReadonlyArray<{ readonly slot: Slot; readonly phase: Phase }>,
  selector: LabelSelector.LabelSelector,
): Routed => {
  const sendable = eligible(members, slots);
  const picks = LabelSelector.matches(selector);
  const { coming, wake } = routeWake(slots, sendable, selector);
  return { instances: Array.filter(sendable, (instance) => instance.online && picks(instance.labels)), coming, wake };
});
