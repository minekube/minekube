import { describe, expect, it } from "bun:test";
import { Array, Effect } from "effect";
import * as Joins from "../src/Joins.ts";
import * as Membership from "../src/Membership.ts";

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

/**
 * The Directory and the Networks of one key, `server`, as their records in memory, with the steps the Worker calls.
 * Each step yields a few times first, as a call to another object does, and fails with `Crash` as often as `crashes`
 * says (in percent), as a Worker that dies there. The invariant is checked at every step: at most one network counts
 * the key as a member.
 */
const world = (seed: number) => {
  const roll = dice(seed);
  let crashes = 0;
  /** Invites a network admitted the key by. */
  const admittedBy = new Set<string>();
  let pointer = Membership.nowhere;
  const seats = new Map<string, Membership.Seat>();
  const rules = new Set<string>();
  const invites = new Map<string, { usedBy?: string }>();
  /** A channel the directory holds, by the admission it was located with: sent on by `admitted`. */
  let parked = false;
  const violations: Array<string> = [];
  const seatOf = (network: string) => seats.get(network) ?? { left: 0 };
  const members = () => Array.map(Array.filter([...seats], ([, seat]) => seat.member !== undefined), ([network]) => network);
  const check = (where: string) => {
    if (members().length > 1) violations.push(`${where}: a member of ${Array.join(members(), " and ")}`);
  };
  const step = <A>(where: string, apply: () => A) =>
    Effect.gen(function* () {
      // Mostly a few turns of the other flows, sometimes many: as a slow call.
      for (let i = roll(8) === 0 ? 12 + roll(12) : roll(4); i > 0; i--) yield* Effect.yieldNow;
      if (roll(100) < crashes) return yield* Effect.fail(new Crash());
      const result = apply();
      check(where);
      return result;
    });
  const useUp = (digests: ReadonlyArray<string>) => {
    for (const digest of digests) invites.delete(digest);
  };

  const directory: Joins.Directory<Crash, never> = {
    begin: (_, network, invite) =>
      step("begin", () => {
        const begun = Membership.begin(pointer, network, invite);
        pointer = begun.pointer;
        useUp(begun.usedUp);
        return begun;
      }),
    rebase: (_, network, epoch, floor) =>
      step("rebase", () => {
        const rebased = Membership.rebase(pointer, network, epoch, floor);
        if (rebased !== undefined) pointer = rebased;
        return rebased?.epoch;
      }),
    admitted: (_, network, epoch) =>
      step("admitted", () => {
        const done = Membership.admitted(pointer, network, epoch);
        if (done === undefined) return false;
        pointer = done.pointer;
        useUp(done.usedUp);
        parked = false;
        return true;
      }),
    drop: (_, network, epoch) =>
      step("drop", () => {
        const dropped = Membership.drop(pointer, network, epoch);
        if (dropped === undefined) return pointer.leaving;
        pointer = dropped.pointer;
        useUp(dropped.usedUp);
        return pointer.leaving;
      }),
    left: (_, network, epoch) => step("left", () => void (pointer = Membership.left(pointer, network, epoch))),
  };

  const network = (name: string): Joins.Network<Crash, never> => ({
    admit: (_, grant, epoch) =>
      step(`admit ${name}`, (): Joins.Admission => {
        const seat = seatOf(name);
        if (!Membership.admits(seat, epoch)) return { _tag: "Stale", floor: Membership.floor(seat) };
        const rule = grant.rule === undefined ? undefined : `${grant.rule.issuer} ${grant.rule.subject}`;
        if (rule !== undefined && !rules.has(`${name} ${rule}`)) return { _tag: "NoRule" };
        if (pointer.invite !== undefined && pointer.network === name && pointer.epoch === epoch) admittedBy.add(pointer.invite);
        seats.set(name, { left: seat.left, member: { epoch, labels: grant.labels, ...(rule === undefined ? {} : { rule }) } });
        return { _tag: "Admitted" };
      }),
    leave: (_, epoch) => step(`leave ${name}`, () => void seats.set(name, Membership.leave(seatOf(name), epoch))),
  });

  const joins = Joins.make({ directory: () => directory, network });

  /** A join with an invite, as the Worker's join route does: the invite first, then `enter`. */
  const joinWithInvite = (network: string, digest: string) =>
    Effect.gen(function* () {
      const invite = yield* step("useInvite", () => invites.get(digest));
      const mine = invite !== undefined && (invite.usedBy === undefined || invite.usedBy === "server");
      if (!mine) return pointer.network === network ? { _tag: "Entered" as const } : { _tag: "Refused" as const };
      invites.set(digest, { usedBy: "server" });
      return yield* joins.enter("server", network, { labels: {} }, digest);
    });

  /** The owner removes the key from `name`, as `mk instances remove`. */
  const remove = (name: string) =>
    Effect.gen(function* () {
      const member = yield* step(`remove ${name}`, () => {
        const seat = seatOf(name);
        if (seat.member === undefined) return undefined;
        seats.set(name, { left: Membership.floor(seat) });
        return seat.member.epoch;
      });
      if (member !== undefined) yield* joins.release("server", name, member);
    });

  /** The trust rule for `subject` in `name` goes, and the keys it let in with it, as `mk trust remove`. */
  const distrust = (name: string, subject: string) =>
    Effect.gen(function* () {
      const evicted = yield* step(`untrust ${name}`, () => {
        rules.delete(`${name} issuer ${subject}`);
        const seat = seatOf(name);
        if (seat.member?.rule !== `issuer ${subject}`) return undefined;
        seats.set(name, { left: Membership.floor(seat) });
        return seat.member.epoch;
      });
      if (evicted !== undefined) yield* joins.release("server", name, evicted);
    });

  /**
   * The key's control channel connects, as the Worker's `connect` does: finishes its leaving list, then goes to its
   * network, which takes it as a member, or the directory holds it while its admission is pending, or the network let
   * it go and the directory follows. Answers where the channel ends up.
   */
  const connect = Effect.gen(function* () {
    const located = yield* step("locate", () => pointer);
    yield* joins.settled("server", located.leaving);
    if (located.network !== undefined) {
      const standing = yield* step(`fetch ${located.network}`, () => Membership.standing(seatOf(located.network ?? ""), located.epoch));
      if (standing === "member") return located.network;
      if (standing === "gone") yield* joins.release("server", located.network, located.epoch);
    }
    return yield* step("directory fetch", () => {
      if (!Membership.waits(pointer, located.epoch)) return "again";
      parked = true;
      return "waits";
    });
  });

  const state = () => ({ pointer, parked, admittedBy, members: members(), violations });
  return {
    joinWithInvite,
    remove,
    distrust,
    connect,
    joins,
    rules,
    invites,
    seats,
    state,
    /** Steps fail this often from now on, in percent. */
    crashing: (percent: number) => void (crashes = percent),
    /** The directory lost its records. */
    forget: () => void (pointer = Membership.nowhere),
  };
};

type World = ReturnType<typeof world>;

/** The key in `network` by an invite, with nothing failing. */
const member = (w: World, network: string, digest: string) =>
  Effect.gen(function* () {
    w.invites.set(digest, {});
    const joined = yield* w.joinWithInvite(network, digest);
    expect(joined._tag).toBe("Entered");
  });

/**
 * Connects until the channel is with a network or waits in the directory, with nothing failing, as the key's next
 * connection repairs what failed steps left.
 */
const repaired = (w: World) =>
  Effect.gen(function* () {
    for (let i = 0; i < 4; i++) {
      const where = yield* w.connect;
      if (where !== "again") return where;
    }
    return "again";
  });

const seeds = Array.range(1, 400);

const run = <A>(effect: Effect.Effect<A, Crash>) => Effect.runPromise(effect);

/** Several flows at once, each ending as it ends, a crash included. */
const together = (flows: ReadonlyArray<Effect.Effect<unknown, Crash>>) => Effect.all(Array.map(flows, (flow) => Effect.exit(flow)), { concurrency: "unbounded" });

/** After a repair, the key is a member only of the network its pointer names, and has no network left to leave. */
const consistent = (w: World, seed: number) => {
  const { pointer, members, violations } = w.state();
  expect(`${seed}: ${Array.join(violations, "; ")}`).toBe(`${seed}: `);
  for (const network of members) expect(`${seed}: member of ${network}, pointer at ${pointer.network ?? "none"}`).toBe(`${seed}: member of ${network}, pointer at ${network}`);
  expect(`${seed}: leaving ${pointer.leaving.length}`).toBe(`${seed}: leaving 0`);
};

describe("joins", () => {
  it("keep a key in at most one network, and after its next connection only in the one its pointer names, whatever interleaves or fails", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        yield* member(w, "alpha", "first");
        w.rules.add("beta issuer racer");
        w.invites.set("to-gamma", {});
        w.crashing(seed % 3 === 0 ? 0 : 15);
        yield* together([
          w.joinWithInvite("gamma", "to-gamma"),
          w.joins.enter("server", "beta", { labels: {}, rule: { issuer: "issuer", subject: "racer" } }),
          w.remove("alpha"),
          w.remove("gamma"),
          w.distrust("beta", "racer"),
          w.connect,
        ]);
        w.crashing(0);
        yield* repaired(w);
        consistent(w, seed);
      }
    })));

  it("use up an invite once a network admitted the key by it, however the join ends", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.invites.set("to-alpha", {});
        w.invites.set("to-beta", {});
        w.crashing(seed % 2 === 0 ? 0 : 15);
        yield* together([w.joinWithInvite("alpha", "to-alpha"), w.joinWithInvite("beta", "to-beta"), w.connect]);
        w.crashing(0);
        yield* repaired(w);
        yield* Effect.all([w.remove("alpha"), w.remove("beta")], { concurrency: 1 });
        yield* repaired(w);
        for (const digest of w.state().admittedBy) {
          const again = yield* w.joinWithInvite(digest === "to-alpha" ? "alpha" : "beta", digest);
          expect(`${seed} ${digest}: ${again._tag}`).toBe(`${seed} ${digest}: Refused`);
        }
        consistent(w, seed);
      }
    })));

  it("finish a move while the key's channel connects again in the middle of it", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        yield* member(w, "alpha", "first");
        w.invites.set("to-beta", {});
        const [joined] = yield* Effect.all([w.joinWithInvite("beta", "to-beta"), w.connect, w.connect, w.connect], { concurrency: "unbounded" });
        expect(`${seed}: ${joined._tag}`).toBe(`${seed}: Entered`);
        const where = yield* repaired(w);
        expect(`${seed}: ${where}`).toBe(`${seed}: beta`);
        consistent(w, seed);
      }
    })));

  it("keep a key in its network when a join of that network fails", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        yield* member(w, "alpha", "first");
        w.rules.add("alpha issuer racer");
        const [joined] = yield* Effect.all([
          w.joins.enter("server", "alpha", { labels: {}, rule: { issuer: "issuer", subject: "racer" } }),
          w.distrust("alpha", "racer"),
        ], { concurrency: "unbounded" });
        if (joined._tag === "NoRule") expect(`${seed}: ${Array.join(w.state().members, ",")}`).toBe(`${seed}: alpha`);
        consistent(w, seed);
      }
    })));

  it("hold a channel in the directory only while no network admitted the key", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.invites.set("to-alpha", {});
        const [, where] = yield* Effect.all([w.joinWithInvite("alpha", "to-alpha"), w.connect], { concurrency: "unbounded" });
        const { parked, pointer } = w.state();
        expect(`${seed}: ${where} ${parked && pointer.admitted === true ? "waits though admitted" : "ok"}`).toBe(`${seed}: ${where} ok`);
      }
    })));

  it("let a key in again after the directory lost its records, past what the network knows", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      yield* member(w, "alpha", "first");
      yield* w.remove("alpha");
      yield* member(w, "alpha", "second");
      w.forget();
      w.invites.set("third", {});
      const joined = yield* w.joinWithInvite("alpha", "third");
      expect(joined._tag).toBe("Entered");
      // The network let the key go by 1 and admitted it by 2: the directory, back at 1, goes past it.
      expect(w.state().pointer.epoch).toBe(3);
      consistent(w, 1);
    })));
});
