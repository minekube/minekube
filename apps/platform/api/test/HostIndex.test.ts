import { describe, expect, it } from "bun:test";
import type { Grant } from "@minekube/network/Instances";
import { Array, Effect, Exit, Option, Order, References } from "effect";
import * as HostIndex from "../src/HostIndex.ts";

/** A die that is the same for a seed: interleavings and failures that repeat. */
const dice = (seed: number) => {
  // xorshift32, in 32-bit integers.
  let state = (Math.imul(seed, 2654435761) ^ 0x9e3779b9) >>> 0 || 1;
  return (sides: number) => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % sides;
  };
};

class Crash {
  readonly _tag = "Crash";
}

const byNetwork = Order.mapInput(Order.String, (shown: HostIndex.Shown) => shown.network);
const sorted = (shown: ReadonlyArray<HostIndex.Shown>) => Array.sort(shown, byNetwork);

const grantOf = (maxRunning: number): Grant => ({ maxRunning, maxMemoryMiB: 1024 * maxRunning, maxVolumeMiB: 0 });

/**
 * The `Hosts` objects and the `Network` objects as their records in memory, with the steps of `HostIndex.make`. Each
 * step yields a few times first, as a call to another object does, and fails with `Crash` as often as `crashes` says
 * (in percent), as a Worker that dies there, before or after the object wrote.
 */
const world = (seed: number) => {
  const roll = dice(seed);
  let crashes = 0;
  /** Per host: its index's records, and the capacity it said. */
  const indexes = new Map<string, { seq: number; rv: number; entries: Map<string, HostIndex.Entry>; pending: Map<string, number>; capacity?: HostIndex.Capacity }>();
  /** The clock of the objects, in milliseconds, which a test may turn back. */
  const clock = { now: 1_000 };
  /** Per network: the grants it holds, and the fence of each host's last change. */
  const networks = new Map<string, { grants: Map<string, Grant>; fences: Map<string, HostIndex.Fence>; unused: Set<string> }>();
  /** Every change an index took, as it took it: the grant the last one of each network sets is where it must end. */
  const intents: Array<{ readonly host: string; readonly network: string; readonly seq: number; readonly grant: Grant | undefined }> = [];
  const indexOf = (host: string) => {
    const found = indexes.get(host) ?? { seq: 0, rv: 0, entries: new Map<string, HostIndex.Entry>(), pending: new Map<string, number>() };
    indexes.set(host, found);
    return found;
  };
  const networkOf = (name: string) => {
    const found = networks.get(name) ?? { grants: new Map(), fences: new Map(), unused: new Set<string>() };
    networks.set(name, found);
    return found;
  };

  /** A call to an object: it may never arrive, or its answer may never come back. */
  const step = <A>(apply: () => A) =>
    Effect.gen(function* () {
      for (let i = roll(4); i > 0; i--) yield* Effect.yieldNow;
      if (roll(100) < crashes) return yield* Effect.fail(new Crash());
      const result = apply();
      for (let i = roll(4); i > 0; i--) yield* Effect.yieldNow;
      if (roll(100) < crashes) return yield* Effect.fail(new Crash());
      return result;
    });

  const index = (host: string): HostIndex.Index<Crash, never> => ({
    intend: (network, grant, free) =>
      step((): HostIndex.Intended => {
        const at = indexOf(host);
        const seq = HostIndex.nextNumber(at.seq, clock.now);
        const asked = HostIndex.intend(at.entries.get(network), seq, grant);
        const entry: HostIndex.Entry = free && grant !== undefined ? { ...asked, free: true } : asked;
        const full = grant === undefined ? undefined : HostIndex.freeFull(at.entries, network, entry, at.capacity);
        if (full !== undefined) return { _tag: "Full", reason: full };
        const over = grant === undefined ? undefined : HostIndex.overCapacity(at.entries, network, entry, at.capacity);
        if (over !== undefined) return { _tag: "OverCapacity", reason: over };
        at.seq = seq;
        at.entries.set(network, entry);
        at.pending.set(network, seq);
        intents.push({ host, network, seq, grant });
        return { _tag: "Intended", seq };
      }),
    rebase: (network, seq, past) =>
      step(() => {
        const at = indexOf(host);
        const next = HostIndex.nextNumber(Math.max(at.seq, past), clock.now);
        const entry = HostIndex.rebase(at.entries.get(network), seq, at.pending.get(network), next);
        if (entry === undefined) return undefined;
        at.seq = next;
        at.entries.set(network, entry);
        at.pending.set(network, next);
        intents.push({ host, network, seq: next, grant: entry.grant });
        return next;
      }),
    applied: (network, seq) =>
      step(() => {
        const at = indexOf(host);
        const result = HostIndex.applied(at.entries.get(network), seq, at.pending.get(network));
        if (result._tag === "Ignored") return false;
        at.pending.delete(network);
        if (result.entry === undefined) at.entries.delete(network);
        else at.entries.set(network, result.entry);
        if (result.moved) at.rv = HostIndex.nextNumber(at.rv, clock.now);
        return result.moved;
      }),
    pending: Effect.suspend(() =>
      step(() => {
        const at = indexOf(host);
        return Array.flatMap([...at.pending], ([network, seq]) => {
          const entry = at.entries.get(network);
          return entry === undefined || entry.seq !== seq ? [] : [{ network, seq, ...(entry.grant === undefined ? {} : { grant: entry.grant }) }];
        });
      })),
  });

  const network = (name: string): HostIndex.Granting<Crash, never> => ({
    setGrant: (host, grant, seq) =>
      step((): HostIndex.SetGrant => {
        const at = networkOf(name);
        // A grant of a host the network does not use is not applied: the network's half is missing.
        if (grant !== undefined && at.unused.has(host)) return { _tag: "Unused" };
        const fenced = HostIndex.fence(at.fences.get(host), seq, grant);
        if (fenced._tag !== "Apply") return fenced;
        const had = at.grants.has(host);
        if (grant === undefined) at.grants.delete(host);
        else at.grants.set(host, grant);
        at.fences.set(host, HostIndex.fenceOf(seq, grant, had));
        return { _tag: "Applied", had };
      }),
  });

  const flows = HostIndex.make({ index, network });
  /** What the host sees in its index. */
  const shown = (host: string) => HostIndex.shownOf([...indexOf(host).entries]);
  /** What the networks grant the host, by name. */
  const granted = (host: string) =>
    sorted(Array.flatMap([...networks], ([name, at]) => Option.match(Option.fromUndefinedOr(at.grants.get(host)), { onNone: (): Array<HostIndex.Shown> => [], onSome: (grant) => [{ network: name, grant }] })));
  return {
    ...flows,
    index,
    network,
    shown,
    /** What the last change each index took of each network sets, for `host`. */
    asked: (host: string) => {
      const last = new Map<string, { readonly seq: number; readonly grant: Grant | undefined }>();
      for (const intent of intents) {
        if (intent.host !== host) continue;
        const before = last.get(intent.network);
        if (before === undefined || before.seq < intent.seq) last.set(intent.network, intent);
      }
      return sorted(Array.flatMap([...last], ([network, { grant }]) => (grant === undefined ? [] : [{ network, grant }])));
    },
    granted,
    pendingCount: (host: string) => indexOf(host).pending.size,
    rv: (host: string) => indexOf(host).rv,
    crash: (percent: number) => void (crashes = percent),
    /** The index of `host` loses every record, as an object that was reset; the clock turns back `by` milliseconds. */
    reset: (host: string, by = 0) => {
      indexes.delete(host);
      clock.now -= by;
    },
    /** The capacity `host` says. */
    capacity: (host: string, capacity: HostIndex.Capacity) => void (indexOf(host).capacity = capacity),
    /** The clock moves on. */
    tick: (ms: number) => void (clock.now += ms),
    /** The network stops using the host (`use(…, false)`), or uses it again. */
    use: (name: string, host: string, uses: boolean) => void (uses ? networkOf(name).unused.delete(host) : networkOf(name).unused.add(host)),
    /** What the host's owner reads of its offers (`HostIndex.offered`). */
    offered: (host: string) => HostIndex.offered([...indexOf(host).entries]),
  };
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error")));

describe("a host's index of the networks that grant it", () => {
  it("shows a grant once the network applied it, a new grant's limits, and nothing after a revoke", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      yield* w.set("host", "alpha", grantOf(2));
      expect(w.shown("host")).toEqual([{ network: "alpha", grant: grantOf(2) }]);
      const first = w.rv("host");
      yield* w.set("host", "alpha", grantOf(4));
      expect(w.shown("host")).toEqual([{ network: "alpha", grant: grantOf(4) }]);
      const second = w.rv("host");
      expect(second).toBeGreaterThan(first);
      // The same grant again changes nothing the host sees: no long-poll wakes for it.
      yield* w.set("host", "alpha", grantOf(4));
      expect(w.rv("host")).toBe(second);
      const revoked = yield* w.set("host", "alpha", undefined);
      expect(revoked).toEqual({ _tag: "Applied", had: true });
      expect(w.shown("host")).toEqual([]);
      const again = yield* w.set("host", "alpha", undefined);
      expect(again).toEqual({ _tag: "Applied", had: false });
      expect(w.pendingCount("host")).toBe(0);
      // Another host's grants are its own.
      yield* w.set("other", "beta", grantOf(1));
      expect([w.shown("host"), w.shown("other")]).toEqual([[], [{ network: "beta", grant: grantOf(1) }]]);
    })));

  it("a change the Worker did not finish stays pending, unseen, until a read applies it again", () =>
    run(Effect.gen(function* () {
      const w = world(2);
      // Asked in the index, never applied: the host sees nothing yet, and the network grants nothing.
      expect((yield* w.index("host").intend("alpha", grantOf(2), false))._tag).toBe("Intended");
      expect([w.shown("host"), w.granted("host"), w.pendingCount("host")]).toEqual([[], [], 1]);
      yield* w.settle("host");
      expect([w.shown("host"), w.granted("host"), w.pendingCount("host")]).toEqual([[{ network: "alpha", grant: grantOf(2) }], [{ network: "alpha", grant: grantOf(2) }], 0]);
      // A revoke the network applied, its index not told: the host still sees it, until a read settles it.
      const intended = yield* w.index("host").intend("alpha", undefined, false);
      const seq = intended._tag === "Intended" ? intended.seq : 0;
      const network = yield* w.set("host", "beta", grantOf(1));
      expect(network._tag).toBe("Applied");
      expect(w.shown("host")).toEqual([{ network: "alpha", grant: grantOf(2) }, { network: "beta", grant: grantOf(1) }]);
      yield* w.settle("host");
      expect([w.shown("host"), w.granted("host")]).toEqual([[{ network: "beta", grant: grantOf(1) }], [{ network: "beta", grant: grantOf(1) }]]);
      // Applying it once more is a no-op that answers as the first time did.
      expect(seq).toBeGreaterThan(0);
    })));

  it("an older change applied after a newer one never undoes it", () =>
    run(Effect.gen(function* () {
      const w = world(3);
      const seqOf = (intended: HostIndex.Intended) => (intended._tag === "Intended" ? intended.seq : 0);
      const older = yield* Effect.map(w.index("host").intend("alpha", grantOf(2), false), seqOf);
      const newer = yield* Effect.map(w.index("host").intend("alpha", undefined, false), seqOf);
      expect(newer).toBeGreaterThan(older);
      yield* w.settle("host");
      expect([w.shown("host"), w.granted("host")]).toEqual([[], []]);
      // The grant's own Worker comes late: the network has the revoke already, and stays so.
      const late = yield* w.network("alpha").setGrant("host", grantOf(2), older);
      expect([late, w.granted("host")]).toEqual([{ _tag: "Superseded", seq: newer }, []]);
      // Another change under the number the network applied is no replay of it.
      const other = yield* w.network("alpha").setGrant("host", grantOf(3), newer);
      expect([other, w.granted("host")]).toEqual([{ _tag: "Superseded", seq: newer }, []]);
      // The revoke applied once more answers as it did the first time.
      const replayed = yield* w.network("alpha").setGrant("host", undefined, newer);
      expect(replayed).toEqual({ _tag: "Done", had: false });
      yield* w.index("host").applied("alpha", older);
      expect([w.shown("host"), w.pendingCount("host")]).toEqual([[], 0]);
    })));

  it("grants and revokes of many networks, crossing and crashing at any step, end where the last asked change says, once a read settles them", () =>
    run(Effect.gen(function* () {
      for (let seed = 1; seed <= 300; seed++) {
        const w = world(seed);
        const roll = dice(seed * 7919);
        w.crash(15);
        const names = Array.map(Array.range(1, 6), (n) => `n${n}`);
        // Each flow is a grant or revoke of one network, run at once with the others, some of them reads that settle.
        const flows = Array.map(Array.range(1, 40), () => {
          const network = names[roll(names.length)] ?? "n1";
          const kind = roll(5);
          return kind === 0 ? w.settle("host") : Effect.asVoid(w.set("host", network, kind === 1 ? undefined : grantOf(1 + roll(4))));
        });
        yield* Effect.forEach(flows, (flow) => Effect.exit(flow), { concurrency: "unbounded" });
        // Without crashes, one read settles whatever stayed pending.
        w.crash(0);
        yield* w.settle("host");
        const shown = sorted(w.shown("host"));
        expect({ seed, shown, pending: w.pendingCount("host") }).toEqual({ seed, shown: w.granted("host"), pending: 0 });
      }
    })), 60_000);

  it("the last asked change wins: the network holds what the index asked last, for each network", () =>
    run(Effect.gen(function* () {
      for (let seed = 1; seed <= 200; seed++) {
        const w = world(seed);
        const roll = dice(seed * 104_729);
        w.crash(25);
        const flows = Array.map(Array.range(1, 30), () => {
          const network = `n${1 + roll(3)}`;
          const grant = roll(3) === 0 ? undefined : grantOf(1 + roll(4));
          // The clock moves on between some flows, and stands between others: numbers of one millisecond count too.
          if (roll(2) === 0) w.tick(1);
          return roll(2) === 0 ? Effect.asVoid(w.set("host", network, grant)) : Effect.andThen(w.index("host").intend(network, grant, false), w.settle("host"));
        });
        const exits = yield* Effect.forEach(flows, (flow) => Effect.exit(flow), { concurrency: "unbounded" });
        // Some crashed, some did not: neither alone would say much.
        expect([Array.some(exits, Exit.isSuccess), Array.some(exits, Exit.isFailure)]).toEqual([true, true]);
        w.crash(0);
        yield* w.settle("host");
        const expected = w.asked("host");
        expect({ seed, granted: w.granted("host"), shown: sorted(w.shown("host")) }).toEqual({ seed, granted: expected, shown: expected });
      }
    })), 60_000);

  it("an index that lost its records never takes a network's newer change for its own: a revoke after it revokes, and a grant grants", () =>
    run(Effect.gen(function* () {
      const w = world(5);
      yield* w.set("host", "alpha", grantOf(2));
      yield* w.set("host", "beta", grantOf(1));
      // The index starts over, its clock turned back an hour: its next numbers are older than the networks' last.
      w.reset("host", 3_600_000);
      const revoked = yield* w.set("host", "alpha", undefined);
      expect([revoked, w.granted("host")]).toEqual([{ _tag: "Applied", had: true }, [{ network: "beta", grant: grantOf(1) }]]);
      const granted = yield* w.set("host", "beta", grantOf(3));
      expect([granted, w.granted("host"), w.shown("host")]).toEqual([{ _tag: "Applied", had: true }, [{ network: "beta", grant: grantOf(3) }], [{ network: "beta", grant: grantOf(3) }]]);
      expect(w.pendingCount("host")).toBe(0);
    })));

  it("a change older than one the index asked since stays unapplied in the index: the newer one's answer is the network's", () =>
    run(Effect.gen(function* () {
      const w = world(6);
      yield* w.set("host", "alpha", grantOf(2));
      const seqOf = (intended: HostIndex.Intended) => (intended._tag === "Intended" ? intended.seq : 0);
      // A revoke asked, then a grant asked and applied before the revoke reaches the network.
      const revoke = yield* Effect.map(w.index("host").intend("alpha", undefined, false), seqOf);
      w.tick(1);
      yield* w.set("host", "alpha", grantOf(4));
      const late = yield* w.network("alpha").setGrant("host", undefined, revoke);
      expect(late._tag).toBe("Superseded");
      const rebased = yield* w.index("host").rebase("alpha", revoke, late._tag === "Superseded" ? late.seq : 0);
      expect([rebased, w.granted("host"), w.shown("host")]).toEqual([undefined, [{ network: "alpha", grant: grantOf(4) }], [{ network: "alpha", grant: grantOf(4) }]]);
    })));

  it("refuses a grant that takes the host's grants past its capacity, and never a revoke or a lower grant", () =>
    run(Effect.gen(function* () {
      const w = world(7);
      w.capacity("host", { maxRunning: 4, maxMemoryMiB: 4096, maxVolumeMiB: 0 });
      yield* w.set("host", "alpha", grantOf(2));
      yield* w.set("host", "beta", grantOf(2));
      const over = yield* w.set("host", "gamma", grantOf(1));
      expect(over._tag === "OverCapacity" ? over.reason : "").toBe("the host's grants would add up to 5 servers running, its capacity is 4");
      const raise = yield* w.set("host", "alpha", grantOf(3));
      expect(raise._tag).toBe("OverCapacity");
      // A lower grant goes in, though it frees nothing until applied: the next one fits once it is.
      expect((yield* w.set("host", "alpha", grantOf(1)))._tag).toBe("Applied");
      expect((yield* w.set("host", "gamma", grantOf(1)))._tag).toBe("Applied");
      expect((yield* w.set("host", "beta", undefined))._tag).toBe("Applied");
      expect(sorted(w.shown("host"))).toEqual([{ network: "alpha", grant: grantOf(1) }, { network: "gamma", grant: grantOf(1) }]);
      // A lower grant still pending counts at its old grant: no grant fits past the most the network may hold.
      yield* w.index("host").intend("gamma", grantOf(0), false);
      expect((yield* w.set("host", "beta", grantOf(3)))._tag).toBe("OverCapacity");
      yield* w.settle("host");
      expect((yield* w.set("host", "beta", grantOf(3)))._tag).toBe("Applied");
      // Over its capacity, as a capacity said lower later leaves it, a change that adds nothing still goes in.
      w.capacity("host", { maxRunning: 1, maxMemoryMiB: 1024, maxVolumeMiB: 0 });
      expect((yield* w.set("host", "beta", grantOf(2)))._tag).toBe("Applied");
      expect((yield* w.set("host", "beta", grantOf(3)))._tag).toBe("OverCapacity");
      // Free grants, the API's own, go in past it and count against no other.
      expect((yield* w.set("host", "delta", grantOf(4), { free: true }))._tag).toBe("Applied");
      expect(Array.filter(w.shown("host"), ({ network }) => network === "delta")).toEqual([{ network: "delta", grant: grantOf(4), free: true }]);
      w.capacity("host", { maxRunning: 6, maxMemoryMiB: 6144, maxVolumeMiB: 0 });
      expect((yield* w.set("host", "epsilon", grantOf(2)))._tag).toBe("Applied");
    })));

  it("gives free grants only within the volumes the host keeps for them, each at its most, and again once one is revoked", () =>
    run(Effect.gen(function* () {
      const w = world(0);
      const free = { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 2048 };
      w.capacity("host", { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 4096, freeVolumeMiB: 4096 });
      expect((yield* w.set("host", "a", free, { free: true }))._tag).toBe("Applied");
      expect((yield* w.set("host", "b", free, { free: true }))._tag).toBe("Applied");
      const full = yield* w.set("host", "c", free, { free: true });
      expect(full).toEqual({ _tag: "Full", reason: "its free networks' volumes would add up to 6144 MiB, it keeps 4096 MiB for them" });
      // An admin's grants count apart, against the rest: they fit, and take nothing of the free share.
      expect((yield* w.set("host", "paid", { ...free, maxVolumeMiB: 4096 }))._tag).toBe("Applied");
      expect((yield* w.set("host", "a", undefined))._tag).toBe("Applied");
      expect((yield* w.set("host", "c", free, { free: true }))._tag).toBe("Applied");
      // Without a share said, free grants go in as before.
      w.capacity("host", { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 4096 });
      expect((yield* w.set("host", "d", free, { free: true }))._tag).toBe("Applied");
      expect(HostIndex.freeFull([], "x", { seq: 1, grant: free }, { maxRunning: 0, maxMemoryMiB: 0, maxVolumeMiB: 0, freeVolumeMiB: 0 })).toBeUndefined();
    })));

  it("holds many networks, and a revoke of one leaves the others", () =>
    run(Effect.gen(function* () {
      const w = world(4);
      const names = Array.map(Array.range(1, 2000), (n) => `n${n}`);
      yield* Effect.forEach(names, (name) => w.set("host", name, grantOf(1)), { concurrency: 32, discard: true });
      expect(w.shown("host").length).toBe(2000);
      yield* w.set("host", "n1000", undefined);
      expect(w.shown("host").length).toBe(1999);
      expect(Array.some(w.shown("host"), ({ network }) => network === "n1000")).toBe(false);
    })));
});

describe("a grant of a host the network does not use", () => {
  it("stays asked and pending, unseen by the host and listed as pending for its owner, until the network uses the host", () =>
    run(Effect.gen(function* () {
      const w = world(11);
      w.use("alpha", "host", false);
      const written = yield* w.set("host", "alpha", grantOf(2));
      expect(written).toEqual({ _tag: "Unused" });
      expect([w.shown("host"), w.granted("host"), w.pendingCount("host"), w.rv("host")]).toEqual([[], [], 1, 0]);
      expect(w.offered("host")).toEqual([{ network: "alpha", grant: grantOf(2), pending: true }]);
      // Reading again applies nothing, as long as the network does not use it.
      yield* w.settle("host");
      expect([w.shown("host"), w.pendingCount("host")]).toEqual([[], 1]);
      // The network says it uses the host: the next read applies what was offered.
      w.use("alpha", "host", true);
      yield* w.settle("host");
      expect(w.shown("host")).toEqual([{ network: "alpha", grant: grantOf(2) }]);
      expect([w.pendingCount("host"), w.offered("host")]).toEqual([0, [{ network: "alpha", grant: grantOf(2) }]]);
    })));

  it("a revoke goes through whether the network uses the host or not, and a changed offer waits as pending next to the grant in force", () =>
    run(Effect.gen(function* () {
      const w = world(12);
      yield* w.set("host", "alpha", grantOf(2));
      w.use("alpha", "host", false);
      // The network stopped using it: the grant in force stays what the host sees, a new offer waits.
      const offeredAgain = yield* w.set("host", "alpha", grantOf(3));
      expect(offeredAgain).toEqual({ _tag: "Unused" });
      expect(w.shown("host")).toEqual([{ network: "alpha", grant: grantOf(2) }]);
      expect(w.offered("host")).toEqual([{ network: "alpha", grant: grantOf(3), pending: true }]);
      const withdrawn = yield* w.set("host", "alpha", undefined);
      expect(withdrawn).toEqual({ _tag: "Applied", had: true });
      expect([w.shown("host"), w.pendingCount("host"), w.offered("host")]).toEqual([[], 0, []]);
    })));
});

describe("whether two grants are the same", () => {
  it("compares every field: the wake modes, when it ends and the sleep time too", () => {
    const base = grantOf(2);
    expect(HostIndex.sameGrant(base, { ...base })).toBe(true);
    expect(HostIndex.sameGrant(base, undefined)).toBe(false);
    expect(HostIndex.sameGrant(undefined, undefined)).toBe(true);
    expect(HostIndex.sameGrant({ ...base, wake: ["onRoute", "manual"] }, { ...base, wake: ["manual", "onRoute"] })).toBe(true);
    expect(HostIndex.sameGrant({ ...base, wake: ["onRoute"] }, { ...base, wake: ["onRoute", "always"] })).toBe(false);
    expect(HostIndex.sameGrant({ ...base, wake: ["onRoute"] }, base)).toBe(false);
    expect(HostIndex.sameGrant({ ...base, until: 1 }, { ...base, until: 2 })).toBe(false);
    expect(HostIndex.sameGrant({ ...base, sleepAfterSeconds: 60 }, base)).toBe(false);
  });
});
