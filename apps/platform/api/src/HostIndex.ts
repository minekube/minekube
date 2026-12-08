/**
 * Which networks grant a host, as its `Hosts` object keeps them: an index of the grants that the `Network` objects
 * hold, so a host learns the networks it serves from one place, live, rather than from its deploy.
 *
 * A grant or a revoke changes two objects, which no transaction spans, so the index is written first, as a log of what
 * is asked: the change goes in as pending with a number of its own (`intend`), then the network applies it (`fence`),
 * then the index marks it applied (`applied`). The network keeps the number of the last change it applied to each
 * host, with the grant it set, and applies none older, so changes that cross, or one applied again, never undo a newer
 * one. A Worker that stops anywhere between leaves the change pending, and the next read of the index applies it again
 * (`Hosts.pending`): the network and the index never drift for longer than until the host's next read. What a host
 * sees is only what its networks applied (`shown`), so a host never opens a socket to a network that does not grant it
 * yet.
 *
 * The numbers only grow, even past an index that lost its records: each is at least the time it was asked, in
 * milliseconds (`nextNumber`). Should a network still hold a newer number than the index's latest change, the index asks
 * that change again past it (`rebase`), rather than take it for applied.
 */
import { type Grant, sameGrant as sameGrants } from "@minekube/network/Instances";
import { Array, Cause, Effect } from "effect";
import { dual } from "effect/Function";

/** What the index keeps of one network. */
export interface Entry {
  /** The number of the latest change asked of the network's grant to the host. */
  readonly seq: number;
  /** The grant that change sets; none for a revoke. */
  readonly grant?: Grant;
  /** The grant the network applied last, as the host sees it; none while it grants the host nothing. */
  readonly shown?: Grant;
  /**
   * A grant the API gave on its own, the free one of a default host (`Hosts.intend`), rather than one an admin gave:
   * free grants may add up past the host's capacity, which the host holds them to as they run.
   */
  readonly free?: true;
}

/** A change still to apply to a network: its number, and the grant it sets (none for a revoke). */
export interface Pending {
  readonly network: string;
  readonly seq: number;
  readonly grant?: Grant;
}

/** A network that grants the host, with its grant, and `free` when the API gave it on its own (`Entry.free`). */
export interface Shown {
  readonly network: string;
  readonly grant: Grant;
  readonly free?: true;
}

/**
 * The most the grants of a host may add up to, as the host says it: servers running at once, memory, volumes; and the
 * volumes its free grants may add up to (`freeVolumeMiB`), if it says so.
 */
export interface Capacity {
  readonly maxRunning: number;
  readonly maxMemoryMiB: number;
  readonly maxVolumeMiB: number;
  readonly freeVolumeMiB?: number;
}

/** The networks that grant a host, with the index's counter of what it showed (a long-poll's cursor) and its capacity. */
export interface Networks {
  readonly resourceVersion: number;
  readonly networks: ReadonlyArray<Shown>;
  readonly capacity?: Capacity;
}

const withGrant = (grant: Grant | undefined) => (grant === undefined ? {} : { grant });
const withShown = (shown: Grant | undefined) => (shown === undefined ? {} : { shown });

/** The number of a change, or of what a host sees: past `last`, and at least `now`, so it grows past lost records. */
export const nextNumber: {
  (now: number): (last: number | undefined) => number;
  (last: number | undefined, now: number): number;
} = dual(2, (last: number | undefined, now: number): number => Math.max((last ?? 0) + 1, now));

/** The entry once change `seq` that sets `grant` was asked: what the host sees stays until the network applied it. */
export const intend: {
  (seq: number, grant: Grant | undefined): (entry: Entry | undefined) => Entry;
  (entry: Entry | undefined, seq: number, grant: Grant | undefined): Entry;
} = dual(3, (entry: Entry | undefined, seq: number, grant: Grant | undefined): Entry => ({ seq, ...withGrant(grant), ...withShown(entry?.shown) }));

/** Whether two grants are the same, every field (`Instances.sameGrant`); two absent ones are. */
export const sameGrant: {
  (b: Grant | undefined): (a: Grant | undefined) => boolean;
  (a: Grant | undefined, b: Grant | undefined): boolean;
} = dual(2, (a: Grant | undefined, b: Grant | undefined): boolean => (a === undefined || b === undefined ? a === b : sameGrants(a, b)));

const fields = ["maxRunning", "maxMemoryMiB", "maxVolumeMiB"] as const;
const units: Readonly<Record<(typeof fields)[number], string>> = { maxRunning: "servers running", maxMemoryMiB: "MiB of memory", maxVolumeMiB: "MiB of volumes" };

/**
 * The most a network may hold of a host by its entry: the larger of what it applied and what was asked since, field
 * by field, as either may be what the network holds until the change is applied.
 */
const most = (entry: Entry, field: (typeof fields)[number]) => Math.max(entry.grant?.[field] ?? 0, entry.shown?.[field] ?? 0);

/**
 * Why change `entry` of `network` would take the host's grants past its `capacity`, if it would: the grants of every
 * network added up, each at its most, over the capacity, and more than before the change. A change that adds nothing
 * where the grants are over, such as a revoke or a lower grant, always goes in. Free grants (`Entry.free`) count
 * nowhere: they share what the host has, as it runs them.
 */
export const overCapacity: {
  (network: string, entry: Entry, capacity: Capacity | undefined): (entries: Iterable<readonly [string, Entry]>) => string | undefined;
  (entries: Iterable<readonly [string, Entry]>, network: string, entry: Entry, capacity: Capacity | undefined): string | undefined;
} = dual(4, (entries: Iterable<readonly [string, Entry]>, network: string, entry: Entry, capacity: Capacity | undefined): string | undefined => {
  if (capacity === undefined) return undefined;
  if (entry.free === true) return undefined;
  const all = Array.filter([...entries], ([, other]) => other.free !== true);
  const others = Array.filter(all, ([name]) => name !== network);
  const before = Array.findFirst(all, ([name]) => name === network);
  for (const field of fields) {
    const rest = Array.reduce(others, 0, (sum, [, other]) => sum + most(other, field));
    const after = rest + most(entry, field);
    const was = rest + (before._tag === "Some" ? most(before.value[1], field) : 0);
    if (after > capacity[field] && after > was) {
      return `the host's grants would add up to ${after} ${units[field]}, its capacity is ${capacity[field]}`;
    }
  }
  return undefined;
});

/**
 * Why a free grant `entry` of `network` would take the host's free grants past the volumes it keeps for them
 * (`Capacity.freeVolumeMiB`), if it would: every free grant's volumes added up, each at its most. None where the host
 * says no such share, or for a grant that is not free.
 */
export const freeFull: {
  (network: string, entry: Entry, capacity: Capacity | undefined): (entries: Iterable<readonly [string, Entry]>) => string | undefined;
  (entries: Iterable<readonly [string, Entry]>, network: string, entry: Entry, capacity: Capacity | undefined): string | undefined;
} = dual(4, (entries: Iterable<readonly [string, Entry]>, network: string, entry: Entry, capacity: Capacity | undefined): string | undefined => {
  const share = capacity?.freeVolumeMiB;
  if (share === undefined || entry.free !== true) return undefined;
  const others = Array.filter([...entries], ([name, other]) => other.free === true && name !== network);
  const after = Array.reduce(others, most(entry, "maxVolumeMiB"), (sum, [, other]) => sum + most(other, "maxVolumeMiB"));
  return after > share ? `its free networks' volumes would add up to ${after} MiB, it keeps ${share} MiB for them` : undefined;
});

/**
 * The network applied change `seq`: the entry as the host sees it now, `undefined` to forget it (a revoke applied),
 * and whether what the host sees changed. `Ignored` for a change that is not the latest asked, which a newer one
 * replaces, or one applied already.
 */
export type Applied = { readonly _tag: "Ignored" } | { readonly _tag: "Applied"; readonly entry: Entry | undefined; readonly moved: boolean };

export const applied: {
  (seq: number, pending: number | undefined): (entry: Entry | undefined) => Applied;
  (entry: Entry | undefined, seq: number, pending: number | undefined): Applied;
} = dual(3, (entry: Entry | undefined, seq: number, pending: number | undefined): Applied => {
  if (entry === undefined || entry.seq !== seq || pending !== seq) return { _tag: "Ignored" };
  const moved = !sameGrant(entry.shown, entry.grant);
  return { _tag: "Applied", entry: entry.grant === undefined ? undefined : { seq, grant: entry.grant, shown: entry.grant, ...(entry.free === true ? { free: true } : {}) }, moved };
});

/**
 * Change `seq` met a network that applied change `past`, which the index does not know as newer: the entry asked again
 * as change `next`, past both, while `seq` is still the latest asked and pending; `undefined` once a newer one was asked,
 * which the network's answer is about.
 */
export const rebase: {
  (seq: number, pending: number | undefined, next: number): (entry: Entry | undefined) => Entry | undefined;
  (entry: Entry | undefined, seq: number, pending: number | undefined, next: number): Entry | undefined;
} = dual(4, (entry: Entry | undefined, seq: number, pending: number | undefined, next: number): Entry | undefined =>
  entry === undefined || entry.seq !== seq || pending !== seq ? undefined : { ...entry, seq: next });

/** The networks a host sees, from its entries in the order the index lists them. */
export const shownOf = (entries: Iterable<readonly [string, Entry]>): ReadonlyArray<Shown> => {
  const shown: Array<Shown> = [];
  for (const [network, entry] of entries) if (entry.shown !== undefined) shown.push({ network, grant: entry.shown, ...(entry.free === true ? { free: true } : {}) });
  return shown;
};

/**
 * A host's grants as its owner reads them: each network's grant as asked last, and `pending` while the network has not
 * applied it, because it does not use the host (`SetGrant`, `Unused`): then the host does not see it.
 */
export const offered = (entries: Iterable<readonly [string, Entry]>): ReadonlyArray<Shown & { readonly pending?: true }> => {
  const offers: Array<Shown & { readonly pending?: true }> = [];
  for (const [network, entry] of entries) {
    if (entry.grant === undefined) continue;
    offers.push({ network, grant: entry.grant, ...(entry.free === true ? { free: true as const } : {}), ...(sameGrant(entry.shown, entry.grant) ? {} : { pending: true as const }) });
  }
  return offers;
};

/**
 * What a network keeps of the last change of a host's grant it applied: its number, the grant it set (none for a
 * revoke), and whether the host had a grant before it, so applying that change again answers what the first time did.
 */
export interface Fence {
  readonly seq: number;
  readonly had: boolean;
  readonly grant?: Grant;
}

/** What a network keeps after it applied change `seq` that sets `grant`, `had` saying whether the host had a grant before. */
export const fenceOf: {
  (grant: Grant | undefined, had: boolean): (seq: number) => Fence;
  (seq: number, grant: Grant | undefined, had: boolean): Fence;
} = dual(3, (seq: number, grant: Grant | undefined, had: boolean): Fence => ({ seq, had, ...withGrant(grant) }));

/**
 * Whether a network applies change `seq` that sets `grant` of a host, by the change it applied last: `Apply` a newer
 * one, `Done` the same one again (answering what it answered then), `Superseded` an older one, or another change of the
 * same number, which never undoes the one applied; it names the number of that one.
 */
export type Fenced = { readonly _tag: "Apply" } | { readonly _tag: "Done"; readonly had: boolean } | { readonly _tag: "Superseded"; readonly seq: number };

export const fence: {
  (seq: number, grant: Grant | undefined): (last: Fence | undefined) => Fenced;
  (last: Fence | undefined, seq: number, grant: Grant | undefined): Fenced;
} = dual(3, (last: Fence | undefined, seq: number, grant: Grant | undefined): Fenced => {
  if (last === undefined || last.seq < seq) return { _tag: "Apply" };
  if (last.seq === seq && sameGrant(last.grant, grant)) return { _tag: "Done", had: last.had };
  return { _tag: "Superseded", seq: last.seq };
});

/**
 * What a network answers a change of a host's grant (`Network.setGrant`, `fence`). `Unused` for a grant of a host the
 * network does not use (`network#uses@host`): the network's half is missing, so nothing is applied, the change stays
 * pending in the index and the host never hears of it, until the network says it uses the host. A revoke is never `Unused`.
 */
export type SetGrant = { readonly _tag: "Applied" | "Done"; readonly had: boolean } | { readonly _tag: "Superseded"; readonly seq: number } | { readonly _tag: "Unused" };

/**
 * What the index answers a change asked of it: its number; why it would take the host past its capacity; or, for a
 * free grant, that the index holds a change of the network already, ever, which a free grant never overrides
 * (`Exists`), or why the host's free grants are full (`Full`, `freeFull`).
 */
export type Intended =
  | { readonly _tag: "Intended"; readonly seq: number }
  | { readonly _tag: "OverCapacity"; readonly reason: string }
  | { readonly _tag: "TooManyPending"; readonly reason: string }
  | { readonly _tag: "Exists" }
  | { readonly _tag: "Full"; readonly reason: string };

/** The `Hosts` steps, of one host's index. */
export interface Index<E, R> {
  /** `free` for a grant the API gives on its own (`Entry.free`): `Exists` once the index ever held a change of the network. */
  readonly intend: (network: string, grant: Grant | undefined, free: boolean) => Effect.Effect<Intended, E, R>;
  readonly applied: (network: string, seq: number) => Effect.Effect<boolean, E, R>;
  /** Change `seq` asked again past `past` (`rebase`): its new number, or none once a newer change was asked. */
  readonly rebase: (network: string, seq: number, past: number) => Effect.Effect<number | undefined, E, R>;
  readonly pending: Effect.Effect<ReadonlyArray<Pending>, E, R>;
}

/** The `Network` step, of one network. */
export interface Granting<E, R> {
  readonly setGrant: (host: string, grant: Grant | undefined, seq: number) => Effect.Effect<SetGrant, E, R>;
}

/**
 * A fault for tests, at a step of `set`: after the index took the change (`intended`), or after the network applied it
 * (`set`), `effect` runs, as a Worker that dies there or is slow.
 */
export interface Fault {
  readonly at: "intended" | "set";
  readonly effect: Effect.Effect<void>;
}

/** The most grants a host's index holds pending at once, that no network applied yet: unused ones wait, so their number is held. */
export const maxPending = 64;

/** How often a change is asked again past a network's newer number before its answer stands. */
const rebases = 3;

/**
 * The steps between a host's index and the networks, for the Worker, which calls one object per step. Generic over
 * the objects, so tests run them against records in memory, interleaved and failing at any step.
 */
export const make = <E, R>({ index, network }: { readonly index: (host: string) => Index<E, R>; readonly network: (name: string) => Granting<E, R> }) => {
  const faultAt = (at: Fault["at"], fault: Fault | undefined) => (fault?.at === at ? fault.effect : Effect.void);

  /**
   * Applies change `seq` to the network, then marks it applied in the index. A network that applied a newer number the
   * index does not know (`Superseded`) gets the change again past it, while it is still the latest asked; else its
   * answer stands, and the index is not told the change was applied.
   */
  const apply = (host: string, name: string, grant: Grant | undefined, seq: number, fault?: Fault) =>
    Effect.gen(function* () {
      let at = seq;
      for (let tries = 0; ; tries++) {
        const result = yield* network(name).setGrant(host, grant, at);
        // The network does not use the host (yet): the change stays asked and pending, which the next read of the index, or the network's saying it uses the host, applies.
        if (result._tag === "Unused") return result;
        if (result._tag !== "Superseded") {
          yield* faultAt("set", fault);
          yield* index(host).applied(name, at);
          return result;
        }
        if (tries >= rebases) return result;
        const next = yield* index(host).rebase(name, at, result.seq);
        if (next === undefined) return result;
        at = next;
      }
    });

  return {
    /**
     * Lets `name` grant `host` `grant`, or nothing (`undefined`): asked in the index first, then applied by the
     * network, then marked applied. What the network answered: whether the host had a grant before; or that the index
     * refused it, past the host's capacity, or a free one after any change of the network (`Exists`). `free` for a grant
     * the API gives on its own (`Entry.free`); a test's
     * `fault` runs at its step.
     */
    set: (host: string, name: string, grant: Grant | undefined, options: { readonly free?: boolean; readonly fault?: Fault | undefined } = {}) =>
      Effect.gen(function* () {
        const { fault } = options;
        const intended = yield* index(host).intend(name, grant, options.free === true);
        if (intended._tag !== "Intended") return intended;
        yield* faultAt("intended", fault);
        return yield* apply(host, name, grant, intended.seq, fault);
      }),

    /**
     * Applies again what the index of `host` holds as pending, as after a Worker that stopped between the two: each
     * change on its own, a failure only logged, so a network that does not answer holds up neither the others nor the
     * read that settles them.
     */
    settle: (host: string) =>
      Effect.flatMap(index(host).pending, (pending) =>
        Effect.forEach(pending, (change) =>
          apply(host, change.network, change.grant, change.seq).pipe(
            Effect.catchCause((cause) => Effect.logWarning(`The grant of ${change.network} to ${host} is still to apply: ${Cause.pretty(cause)}`)),
          ), { concurrency: 8, discard: true })),
  };
};
