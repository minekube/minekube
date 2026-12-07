import { describe, expect, it } from "bun:test";
import type { Grant, Spec } from "@minekube/network/Instances";
import { Array, Effect, Order, References, String } from "effect";
import * as Joins from "../src/Joins.ts";
import * as Managed from "../src/Managed.ts";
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

/** The host that runs the managed instances of the tests. */
const host = "host";
const spec: Spec = { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } };
const grant: Grant = { maxRunning: 10, maxMemoryMiB: 65_536, maxVolumeMiB: 0 };

/**
 * The Directory and the Networks, as their records in memory, with the steps the Worker calls, for the key `server`
 * unless a flow names another. Each step yields a few times first, as a call to another object does, and fails with
 * `Crash` as often as `crashes` says (in percent), as a Worker that dies there. The invariants are checked at every
 * step: at most one network counts a key as a member; an invite admits a key at most once; a network that took a key
 * out (`remove`, `distrust`) admits it again only by a new invite or a trust rule; a managed instance has at most one
 * member key, of its current generation, and it is the one its slot names.
 */
const world = (seed: number) => {
  const roll = dice(seed);
  let crashes = 0;
  /** Invites a network admitted a key by. */
  const admittedBy = new Set<string>();
  /** Networks that took a key out (`<network> <id>`), since which they admitted it by no new invite or trust rule, and when. */
  const out = new Set<string>();
  const outAt = new Map<string, number>();
  const pointers = new Map<string, Membership.Pointer>();
  /** Seats by `<network> <id>`. */
  const seats = new Map<string, Membership.Seat>();
  const rules = new Set<string>();
  const invites = new Map<string, Membership.Invite>();
  /** Invites by the times they were made, which `remove` compares to admit a key only by a newer one. */
  const made = new Map<string, number>();
  let clock = 0;
  /** Unix ms, for what waits (`Managed.due`); only `later` moves it. */
  let wall = 0;
  /** Keys whose channel the directory holds, by the admission it was located with: sent on by `admitted`. */
  const parked = new Set<string>();
  /** Managed instances by `<network> <name>`. */
  const slots = new Map<string, Managed.Stored>();
  /** Keys a change of a managed instance without volumes retired, by `<network> <name>` (`retired:<name>:<id>`). */
  const retiredKeys = new Map<string, Array<Managed.Retired>>();
  const asked: Array<string> = [];
  /** Keys the network and the directory forgot (`Network.observe`, `Directory.forget`). */
  const forgotten = new Set<string>();
  /** The managed instance each key was last admitted as, and for which generation. */
  const boundAs = new Map<string, { readonly network: string; readonly name: string; readonly generation: number }>();
  const violations: Array<string> = [];
  const keys = new Set<string>(["server"]);
  const pointerOf = (id: string) => pointers.get(id) ?? Membership.nowhere;
  const seatOf = (network: string, id: string) => seats.get(`${network} ${id}`) ?? { left: 0 };
  const setSeat = (network: string, id: string, seat: Membership.Seat) => void seats.set(`${network} ${id}`, seat);
  /**
   * The network lets the key go by `epoch` (`Membership.leave`), and, in the same transaction, unbinds it from the
   * instance its membership names (`Managed.left`), as the `Network` object does.
   */
  const letGo = (network: string, id: string, epoch: number) => {
    const before = seatOf(network, id);
    const after = Membership.leave(before, epoch);
    setSeat(network, id, after);
    const instance = before.member?.instance;
    if (instance === undefined || after.member !== undefined) return;
    const slot = slots.get(`${network} ${instance.name}`);
    const unbound = Managed.live(slot) ? Managed.left(slot, id, epoch, { now: ++clock, version: clock }) : undefined;
    if (unbound !== undefined) slots.set(`${network} ${instance.name}`, unbound);
  };
  const members = (id: string) => Array.map(Array.filter([...seats], ([at, seat]) => String.endsWith(at, ` ${id}`) && seat.member !== undefined), ([at]) => String.split(at, " ")[0] ?? "");
  const check = (where: string) => {
    for (const id of keys) if (members(id).length > 1) violations.push(`${where}: ${id} a member of ${Array.join(members(id), " and ")}`);
    for (const id of forgotten) {
      for (const network of members(id)) if (seatOf(network, id).member?.instance !== undefined) violations.push(`${where}: ${id} forgotten, but in ${network} as an instance again`);
    }
    for (const [at, slot] of slots) {
      if (!Managed.live(slot)) continue;
      const [network, name = ""] = String.split(at, " ");
      const holders = Array.filter([...keys], (id) => seatOf(network, id).member !== undefined && boundAs.get(id)?.network === network && boundAs.get(id)?.name === name);
      if (holders.length > 1) violations.push(`${where}: ${at} held by ${Array.join(holders, " and ")}`);
      for (const id of holders) if (boundAs.get(id)?.generation !== slot.generation) violations.push(`${where}: ${id} a member as ${at} of an earlier generation`);
      const named = slot.member;
      if (named !== undefined && seatOf(network, named.id).member?.epoch !== named.epoch) violations.push(`${where}: ${at} names ${named.id}, no member by ${named.epoch}`);
    }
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
    locate: (id) => step("locate", () => pointerOf(id)),
    begin: (id, network, invite) =>
      step("begin", () => {
        const begun = Membership.begin(pointerOf(id), network, invite);
        pointers.set(id, begun.pointer);
        useUp(begun.usedUp);
        return begun;
      }),
    rebase: (id, network, epoch, floor) =>
      step("rebase", () => {
        const rebased = Membership.rebase(pointerOf(id), network, epoch, floor);
        if (rebased !== undefined) pointers.set(id, rebased);
        return rebased?.epoch;
      }),
    admitted: (id, network, epoch) =>
      step("admitted", () => {
        const done = Membership.admitted(pointerOf(id), network, epoch);
        if (done === undefined) return false;
        pointers.set(id, done.pointer);
        useUp(done.usedUp);
        parked.delete(id);
        return true;
      }),
    drop: (id, network, epoch) =>
      step("drop", () => {
        const dropped = Membership.drop(pointerOf(id), network, epoch);
        if (dropped === undefined) return pointerOf(id).leaving;
        pointers.set(id, dropped.pointer);
        useUp(dropped.usedUp);
        return dropped.pointer.leaving;
      }),
    left: (id, network, epoch) => step("left", () => void pointers.set(id, Membership.left(pointerOf(id), network, epoch))),
  };

  const network = (name: string): Joins.Network<Crash, never> => ({
    admit: (id, grant, epoch) =>
      step(`admit ${name}`, () => {
        const seat = seatOf(name, id);
        const rule = grant.rule === undefined ? undefined : `${grant.rule.issuer} ${grant.rule.subject}`;
        const invite = grant.invite;
        const slotAt = grant.instance === undefined ? undefined : `${name} ${grant.instance.name}`;
        const slot = slotAt === undefined ? undefined : slots.get(slotAt);
        const instance = grant.instance === undefined ? undefined : Managed.place(slot, grant.instance, id, seat.member?.instance?.name, 0);
        const admission = Membership.admission(seat, { epoch, invite, ruleGone: rule !== undefined && !rules.has(`${name} ${rule}`), instance });
        if (admission._tag !== "Admitted") return admission;
        if (seat.member === undefined && invite !== undefined) {
          if (admittedBy.has(invite)) violations.push(`admit ${name}: by ${invite} again`);
          admittedBy.add(invite);
        }
        if (seat.member === undefined && out.has(`${name} ${id}`)) {
          if (rule === undefined && (invite === undefined || (made.get(invite) ?? 0) < (outAt.get(`${name} ${id}`) ?? 0))) violations.push(`admit ${name}: taken out, in again by nothing new`);
          out.delete(`${name} ${id}`);
        }
        const as = grant.instance === undefined ? {} : { instance: { name: grant.instance.name, generation: grant.instance.generation } };
        setSeat(name, id, { ...seat, member: { epoch, labels: grant.labels, ...(rule === undefined ? {} : { rule }), ...(invite === undefined ? {} : { invite }), ...as } });
        // The same transaction binds the key to the instance it enrolled for, and spends the token.
        if (slotAt !== undefined && grant.instance !== undefined && Managed.live(slot)) {
          slots.set(slotAt, Managed.bind(slot, id, epoch, { now: ++clock, version: clock }));
          boundAs.set(id, { network: name, name: grant.instance.name, generation: grant.instance.generation });
        }
        return admission;
      }),
    leave: (id, epoch) => step(`leave ${name}`, () => letGo(name, id, epoch)),
    held: (id, epoch) =>
      step(`held ${name}`, () => {
        const standing = Membership.standing(seatOf(name, id), epoch);
        return { standing, bound: standing === "member" && seatOf(name, id).member?.instance !== undefined };
      }),
  });

  const joins = Joins.make({ directory: () => directory, network });

  /** Makes an invite to `network`. */
  const invite = (network: string, digest: string) => {
    invites.set(digest, { network, expiresAt: Number.POSITIVE_INFINITY });
    made.set(digest, ++clock);
  };

  /**
   * A join with an invite, as the Worker's join route does: where the key is first, then the invite, then `enter`. A
   * managed instance's key stays as it is.
   */
  const joinWithInvite = (network: string, digest: string, id = "server") =>
    Effect.gen(function* () {
      keys.add(id);
      const { quiet, bound, owner } = yield* joins.ahead(id, network);
      if (owner !== undefined) return { _tag: "Refused" as const };
      if (bound) return { _tag: "Entered" as const };
      const shown = yield* step("useInvite", () => {
        const stored = invites.get(digest);
        if (stored === undefined || !Membership.usable(stored, id, network, 0)) return false;
        invites.set(digest, { ...stored, usedBy: id });
        return true;
      });
      if (!shown) return quiet ? { _tag: "Entered" as const } : { _tag: "Refused" as const };
      return yield* joins.enter(id, network, { labels: {}, invite: digest });
    });

  /** The network takes the key out: from now on, it admits it only by a new invite or trust rule. */
  const takeOut = (name: string, id: string, seat: Membership.Seat) => {
    letGo(name, id, Membership.floor(seat));
    out.add(`${name} ${id}`);
    outAt.set(`${name} ${id}`, ++clock);
  };

  /** The owner removes the key from `name`, as `mk instances delete <id>`. */
  const remove = (name: string, id = "server") =>
    Effect.gen(function* () {
      const member = yield* step(`remove ${name}`, () => {
        const seat = seatOf(name, id);
        if (seat.member === undefined) return undefined;
        takeOut(name, id, seat);
        return seat.member.epoch;
      });
      if (member !== undefined) yield* joins.release(id, name, member);
    });

  /**
   * The owner deletes the instance `id` of `name` by its key id (`DELETE …/instances/:ref`): the network refuses the key
   * of a managed instance, which goes by its name, else takes the key out; then the directory lets it go.
   */
  const removeById = (name: string, id: string) =>
    Effect.gen(function* () {
      const result = yield* step(`delete ${id}`, () => {
        const seat = seatOf(name, id);
        if (seat.member === undefined) return { _tag: "NotFound" as const };
        const bound = seat.member.instance === undefined ? undefined : slots.get(`${name} ${seat.member.instance.name}`);
        if (Managed.live(bound) && bound.member?.id === id) return { _tag: "Conflict" as const };
        takeOut(name, id, seat);
        return { _tag: "Removed" as const, epoch: seat.member.epoch };
      });
      if (result._tag === "Removed") yield* joins.release(id, name, result.epoch);
      return result._tag;
    });

  /** The trust rule for `subject` in `name` goes, and the keys it let in with it, as `mk trust remove`. */
  const distrust = (name: string, subject: string, id = "server") =>
    Effect.gen(function* () {
      const evicted = yield* step(`untrust ${name}`, () => {
        rules.delete(`${name} issuer ${subject}`);
        const seat = seatOf(name, id);
        if (seat.member?.rule !== `issuer ${subject}`) return undefined;
        takeOut(name, id, seat);
        return seat.member.epoch;
      });
      if (evicted !== undefined) yield* joins.release(id, name, evicted);
    });

  /**
   * The key's control channel connects, as the Worker's `connect` does: finishes its leaving list, then goes to its
   * network, which takes it as a member (and the directory hears it admitted it, if it missed that), or the directory
   * holds it while its admission is pending, or the network let it go and the directory follows. Answers where the
   * channel ends up.
   */
  const connect = (id = "server") =>
    Effect.gen(function* () {
      const located = yield* step("locate", () => pointerOf(id));
      yield* joins.settled(id, located.leaving);
      if (located.network !== undefined) {
        const standing = yield* step(`fetch ${located.network}`, () => Membership.standing(seatOf(located.network ?? "", id), located.epoch));
        if (standing === "member") {
          yield* joins.confirm(id, located);
          return located.network;
        }
        if (standing === "gone") yield* joins.release(id, located.network, located.epoch);
      }
      return yield* step("directory fetch", () => {
        if (!Membership.waits(pointerOf(id), located.epoch)) return "again";
        parked.add(id);
        return "waits";
      });
    });

  /** The managed instance `name` of `network`, as `ensure` creates it, running on `host`. */
  const ensure = (network: string, name: string) => {
    const ensured = Managed.ensure(slots.get(`${network} ${name}`), name, { spec }, { now: ++clock, version: clock, hosting: { host, grant }, usage: Managed.usage([], [], undefined) });
    if (ensured._tag === "Created") slots.set(`${network} ${name}`, ensured.slot);
  };

  /**
   * Takes out a key a change of the managed instance `name` unbound, in the network's step that changed it, and
   * remembers it, as its instance has no volume.
   */
  const retireIn = (network: string, name: string, retired: Managed.Retired | undefined) => {
    if (retired === undefined) return retired;
    letGo(network, retired.id, retired.epoch);
    if (retired.volumeless) retiredKeys.set(`${network} ${name}`, [...(retiredKeys.get(`${network} ${name}`) ?? []), retired]);
    return retired;
  };

  /** The directory lets go of a key the network unbound, as the Worker does after the network's step. */
  const released = (network: string, retired: Managed.Retired | undefined) => (retired === undefined ? Effect.void : joins.release(retired.id, network, retired.epoch));

  /**
   * The host asks for a token for the instance's current generation (`Network.enroll`), naming the key it saw bound,
   * if any, to re-key it: the network takes that key out in the same step, then the Worker has the directory let it
   * go. A key bound meanwhile keeps the slot (`Bound`), and the token answered lets nobody in. Answers the token.
   */
  const enroll = (network: string, name: string) =>
    Effect.gen(function* () {
      const token = `token-${++clock}`;
      const seen = yield* step(`get ${name}`, () => {
        const slot = slots.get(`${network} ${name}`);
        return Managed.live(slot) ? slot.member?.id : undefined;
      });
      const retired = yield* step(`enroll ${name}`, () => {
        const slot = slots.get(`${network} ${name}`);
        const enrolled = Managed.enroll(slot, Managed.live(slot) ? slot.generation : 0, host, token, { now: clock, version: ++clock }, seen);
        if (enrolled._tag !== "Token") return undefined;
        slots.set(`${network} ${name}`, enrolled.slot);
        return retireIn(network, name, enrolled.retired);
      });
      yield* released(network, retired);
      return token;
    });

  /** The owner replaces the instance with a new spec (`set`), a new generation, which unbinds its key. */
  const replace = (network: string, name: string) =>
    Effect.gen(function* () {
      const retired = yield* step(`replace ${name}`, () => {
        const slot = slots.get(`${network} ${name}`);
        const current = Managed.live(slot) ? slot.spec.resources.memoryMiB : 0;
        const set = Managed.set(slot, { spec: { ...spec, resources: { memoryMiB: current + 256 } }, force: true }, undefined, {
          now: ++clock,
          version: clock,
          hosting: { host, grant },
          usage: Managed.usage([], [], undefined),
        });
        if (set._tag !== "Set") return undefined;
        slots.set(`${network} ${name}`, set.slot);
        return retireIn(network, name, set.retired);
      });
      yield* released(network, retired);
    });

  /** The owner deletes the instance, which unbinds its key at once. */
  const destroy = (network: string, name: string) =>
    Effect.gen(function* () {
      const retired = yield* step(`delete ${name}`, () => {
        const removed = Managed.remove(slots.get(`${network} ${name}`), undefined, { now: ++clock, version: clock });
        if (removed._tag !== "Removed") return undefined;
        slots.set(`${network} ${name}`, removed.slot);
        return retireIn(network, name, removed.retired);
      });
      yield* released(network, retired);
    });

  /**
   * The host saw the instance's current generation gone (`Network.observe`): a deleted one becomes a tombstone, and
   * the network answers the keys it retired from any of its instances that are gone with their generation
   * (`Managed.forgettable`) and not let in again, on every observation. The Worker has the directory forget each
   * (`Directory.forget`, `Membership.forgetting`), then the network (`Network.forgotten`), which checks again, keeps
   * a key the directory is not done with (`Pending`), and keeps `left:` of one it points elsewhere; a step that fails
   * leaves the rest to the next observation.
   */
  const observeGone = (network: string, name: string) =>
    Effect.gen(function* () {
      yield* step(`observe ${name}`, () => {
        const before = slots.get(`${network} ${name}`);
        if (!Managed.live(before)) return;
        const observed = Managed.observe(before, host, { name, generation: before.generation, state: "Gone" }, { now: ++clock, version: clock });
        if (observed._tag === "Observed") slots.set(`${network} ${name}`, observed.stored);
      });
      /** The network's retired keys, by the instance they were retired from. */
      const retiredOf = () => Array.filter([...retiredKeys], ([at]) => String.startsWith(at, `${network} `));
      const forget = yield* step("forgettable", () =>
        Array.take(
          Array.flatMap(retiredOf(), ([at, retired]) =>
            Array.filter(retired, (one) => Managed.due(one, wall) && Managed.forgettable(slots.get(at), one) && seatOf(network, one.id).member === undefined)),
          Managed.forgetAtOnce,
        ));
      asked.push(...Array.map(forget, ({ id }) => id));
      const answers = new Map<string, Membership.Forgetting>();
      for (const { id, epoch } of forget) {
        const answer = yield* step(`forget ${id}`, () => {
          const current = pointers.get(id);
          if (current !== undefined && Membership.forgets(current, network, epoch)) {
            pointers.delete(id);
            forgotten.add(id);
          }
          return Membership.forgetting(current, network, epoch);
        });
        answers.set(`${id} ${epoch}`, answer);
      }
      yield* step("forgotten", () => {
        for (const [at, retired] of retiredOf()) {
          const kept: Array<Managed.Retired> = [];
          for (const one of retired) {
            const seat = seatOf(network, one.id);
            const answer = answers.get(`${one.id} ${one.epoch}`);
            if (answer === "Pending" && Managed.forgettable(slots.get(at), one) && seat.member === undefined) kept.push(Managed.postponed(one, wall));
            else if (answer === undefined || answer === "Pending" || !Managed.forgettable(slots.get(at), one) || seat.member !== undefined) kept.push(one);
            else if (answer === "Forgotten" && seat.left === one.epoch) seats.delete(`${network} ${one.id}`);
          }
          retiredKeys.set(at, kept);
        }
      });
    });

  /**
   * A join with an enrollment token, as the Worker's join route does for `mke_` tokens: where the key is first, then
   * the token (`Network.enrollment`, at `now`), then `enter` with the grant it gives.
   */
  const joinWithToken = (network: string, name: string, token: string, id: string, now = 0) =>
    Effect.gen(function* () {
      keys.add(id);
      const { quiet, owner } = yield* joins.ahead(id, network);
      if (owner !== undefined) return { _tag: "Refused" as const };
      const enrolled = yield* step(`enrollment ${name}`, () => Managed.enrollment(slots.get(`${network} ${name}`), token, now, seatOf(network, id).member?.instance?.name));
      if (enrolled._tag === "Unknown") return quiet ? { _tag: "Entered" as const } : { _tag: "Refused" as const };
      return yield* joins.enter(id, network, enrolled.grant);
    });

  const state = (id = "server") => ({ pointer: pointerOf(id), parked: parked.has(id), admittedBy, members: members(id), violations });
  return {
    invite,
    joinWithInvite,
    remove,
    removeById,
    distrust,
    connect,
    ensure,
    enroll,
    replace,
    destroy,
    observeGone,
    joinWithToken,
    joins,
    rules,
    invites,
    seats,
    pointers,
    slots,
    retiredKeys,
    forgotten,
    /** The retired keys the network asked the directory about, in order. */
    asked,
    /** Time passes. */
    later: (ms: number) => void (wall += ms),
    state,
    /** Steps fail this often from now on, in percent. */
    crashing: (percent: number) => void (crashes = percent),
    /** The directory lost its records. */
    forget: () => pointers.clear(),
  };
};

type World = ReturnType<typeof world>;

/** The key in `network` by an invite, with nothing failing. */
const member = (w: World, network: string, digest: string) =>
  Effect.gen(function* () {
    w.invite(network, digest);
    const joined = yield* w.joinWithInvite(network, digest);
    expect(joined._tag).toBe("Entered");
  });

/**
 * Connects until the channel is with a network or waits in the directory, with nothing failing, as the key's next
 * connection repairs what failed steps left.
 */
const repaired = (w: World, id = "server") =>
  Effect.gen(function* () {
    for (let i = 0; i < 4; i++) {
      const where = yield* w.connect(id);
      if (where !== "again") return where;
    }
    return "again";
  });

const seeds = Array.range(1, 400);

/** Runs a test, without the warnings of the steps that fail on purpose. */
const run = <A>(effect: Effect.Effect<A, Crash>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error")));

/** Several flows at once, each ending as it ends, a crash included. */
const together = (flows: ReadonlyArray<Effect.Effect<unknown, Crash>>) => Effect.all(Array.map(flows, (flow) => Effect.exit(flow)), { concurrency: "unbounded" });

/** After a repair, the key is a member only of the network its pointer names, and has no network left to leave. */
const consistent = (w: World, seed: number, id = "server") => {
  const { pointer, members, violations } = w.state(id);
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
        w.invite("gamma", "to-gamma");
        w.crashing(seed % 3 === 0 ? 0 : 15);
        yield* together([
          w.joinWithInvite("gamma", "to-gamma"),
          w.joins.enter("server", "beta", { labels: {}, rule: { issuer: "issuer", subject: "racer" } }),
          w.remove("alpha"),
          w.remove("gamma"),
          w.distrust("beta", "racer"),
          w.connect(),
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
        w.invite("alpha", "to-alpha");
        w.invite("beta", "to-beta");
        w.crashing(seed % 2 === 0 ? 0 : 15);
        yield* together([w.joinWithInvite("alpha", "to-alpha"), w.joinWithInvite("beta", "to-beta"), w.connect()]);
        w.crashing(0);
        // A member's connection tells the directory its network admitted it, if a failed join did not.
        if ((yield* repaired(w)) !== "waits") {
          const { pointer } = w.state();
          expect(`${seed}: ${pointer.admitted === true} ${pointer.invite ?? "used up"}`).toBe(`${seed}: true used up`);
        }
        yield* Effect.all([w.remove("alpha"), w.remove("beta")], { concurrency: 1 });
        yield* repaired(w);
        for (const digest of w.state().admittedBy) {
          const again = yield* w.joinWithInvite(digest === "to-alpha" ? "alpha" : "beta", digest);
          expect(`${seed} ${digest}: ${again._tag}`).toBe(`${seed} ${digest}: Refused`);
        }
        consistent(w, seed);
      }
    })));

  it("keep a key a network took out from coming back by the invite it joined with, whatever failed in between", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.invite("alpha", "to-alpha");
        w.crashing(seed % 4 === 0 ? 0 : 30);
        yield* Effect.exit(w.joinWithInvite("alpha", "to-alpha"));
        yield* together([w.remove("alpha"), w.joinWithInvite("alpha", "to-alpha")]);
        yield* together([w.joinWithInvite("alpha", "to-alpha"), w.connect()]);
        w.crashing(0);
        yield* w.joinWithInvite("alpha", "to-alpha");
        yield* repaired(w);
        yield* w.joinWithInvite("alpha", "to-alpha");
        // In alpha still, or out and waiting for a network: not pointed at alpha, which never admits it again.
        const where = yield* repaired(w);
        expect(`${seed}: ${where} ${w.state().pointer.network ?? "nowhere"}`).toBe(`${seed}: ${where === "alpha" ? "alpha alpha" : "waits nowhere"}`);
        consistent(w, seed);
      }
    })));

  it("finish a move while the key's channel connects again in the middle of it", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        yield* member(w, "alpha", "first");
        w.invite("beta", "to-beta");
        const [joined] = yield* Effect.all([w.joinWithInvite("beta", "to-beta"), w.connect(), w.connect(), w.connect()], { concurrency: "unbounded" });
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
        w.invite("alpha", "to-alpha");
        const [, where] = yield* Effect.all([w.joinWithInvite("alpha", "to-alpha"), w.connect()], { concurrency: "unbounded" });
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
      w.invite("alpha", "third");
      const joined = yield* w.joinWithInvite("alpha", "third");
      expect(joined._tag).toBe("Entered");
      // The network let the key go by 1 and admitted it by 2: the directory, back at 1, goes past it.
      expect(w.state().pointer.epoch).toBe(3);
      consistent(w, 1);
    })));
});

describe("enrollments", () => {
  /** Whether `id` is a member of `network`. */
  const memberOf = (w: World, network: string, id: string) => Array.contains(w.state(id).members, network);
  const slot = (w: World) => {
    const stored = w.slots.get("alpha round");
    return Managed.live(stored) ? stored : undefined;
  };

  it("let at most one key in as an instance, of its current generation, whatever interleaves or fails", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.ensure("alpha", "round");
        const first = yield* w.enroll("alpha", "round");
        w.crashing(seed % 3 === 0 ? 0 : 15);
        yield* together([
          w.joinWithToken("alpha", "round", first, "k1"),
          w.joinWithToken("alpha", "round", first, "k2"),
          // The host re-keys, as after its instance lost its key, and a new key shows the new token.
          Effect.flatMap(w.enroll("alpha", "round"), (second) => w.joinWithToken("alpha", "round", second, "k3")),
          seed % 2 === 0 ? w.replace("alpha", "round") : Effect.void,
          w.connect("k1"),
          w.connect("k2"),
        ]);
        w.crashing(0);
        for (const id of ["k1", "k2", "k3"]) {
          yield* repaired(w, id);
          consistent(w, seed, id);
        }
        const inside = Array.filter(["k1", "k2", "k3"], (id) => memberOf(w, "alpha", id));
        expect(`${seed}: ${inside.length <= 1}`).toBe(`${seed}: true`);
        // The instance names its one member, if it has one.
        expect(`${seed}: ${slot(w)?.member === undefined ? "none" : "bound"}`).toBe(`${seed}: ${inside.length === 0 ? "none" : "bound"}`);
      }
    })));

  it("let exactly one of two keys racing with one token in", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.ensure("alpha", "round");
        const token = yield* w.enroll("alpha", "round");
        const joined = yield* Effect.all([w.joinWithToken("alpha", "round", token, "k1"), w.joinWithToken("alpha", "round", token, "k2")], { concurrency: "unbounded" });
        // The other is refused as it shows the token spent already, or at its admission, as both showed it first.
        const outcome = Array.join(Array.sort(Array.map(joined, (result) => result._tag), Order.String), " ");
        expect(`${seed}: ${outcome === "Entered Refused" || outcome === "Entered Fenced"}`).toBe(`${seed}: true`);
        const inside = Array.filter(["k1", "k2"], (id) => memberOf(w, "alpha", id));
        expect(`${seed}: ${inside.length} ${slot(w)?.member?.id === inside[0]}`).toBe(`${seed}: 1 true`);
        for (const id of ["k1", "k2"]) {
          yield* repaired(w, id);
          consistent(w, seed, id);
        }
      }
    })));

  it("let only the key with the new token in once the host re-keyed the instance, unless another key was bound before the re-key", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.ensure("alpha", "round");
        const first = yield* w.enroll("alpha", "round");
        const [, second] = yield* Effect.all([
          w.joinWithToken("alpha", "round", first, "k1"),
          Effect.flatMap(w.enroll("alpha", "round"), (token) => w.joinWithToken("alpha", "round", token, "k2")),
        ], { concurrency: "unbounded" });
        for (const id of ["k1", "k2"]) yield* repaired(w, id);
        // The host re-keys the key it saw bound, if any: k1, bound after the host looked, keeps the slot (`Bound`), and
        // the token the host got lets nobody in; else k2 holds it, and k1 is out.
        const holder = second._tag === "Entered" ? "k2" : "k1";
        expect(`${seed}: ${memberOf(w, "alpha", "k1")} ${memberOf(w, "alpha", "k2")} ${slot(w)?.member?.id}`).toBe(`${seed}: ${holder === "k1"} ${holder === "k2"} ${holder}`);
        consistent(w, seed, "k1");
        consistent(w, seed, "k2");
      }
    })));

  it("fence a key enrolled for an earlier generation", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      // The key showed its token, then the instance was replaced before the network admitted it.
      const shown = Managed.enrollment(w.slots.get("alpha round"), token, 0, undefined);
      if (shown._tag !== "Enrolled") throw new Error(shown._tag);
      yield* w.replace("alpha", "round");
      const entered = yield* w.joins.enter("k1", "alpha", shown.grant);
      expect(entered._tag).toBe("Fenced");
      expect(memberOf(w, "alpha", "k1")).toBe(false);
      // Out, and waiting for a network: the directory no longer points it at alpha.
      const where = yield* repaired(w, "k1");
      expect(where).toBe("waits");
      expect(w.state("k1").pointer.network).toBeUndefined();
      consistent(w, 1, "k1");
      // Its token is no good for the new generation either.
      expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Refused");
    })));

  it("keep out a key whose instance was replaced or deleted while it joined, whatever interleaves or fails", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.ensure("alpha", "round");
        const token = yield* w.enroll("alpha", "round");
        w.crashing(seed % 3 === 0 ? 0 : 15);
        yield* together([w.joinWithToken("alpha", "round", token, "k1"), seed % 2 === 0 ? w.replace("alpha", "round") : w.destroy("alpha", "round"), w.connect("k1")]);
        w.crashing(0);
        yield* repaired(w, "k1");
        consistent(w, seed, "k1");
        const stored = w.slots.get("alpha round");
        const changed = Managed.live(stored) && (stored.generation > 1 || stored.desired === "Gone");
        // Once the change happened, the key is out, whichever came first.
        if (changed) expect(`${seed}: ${memberOf(w, "alpha", "k1")}`).toBe(`${seed}: false`);
      }
    })));

  it("let a removal by key id take out a server that joined by itself, never a managed instance's key, whatever interleaves or fails", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.ensure("alpha", "round");
        const token = yield* w.enroll("alpha", "round");
        expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Entered");
        w.invite("alpha", "hub");
        expect((yield* w.joinWithInvite("alpha", "hub", "k2"))._tag).toBe("Entered");
        w.crashing(seed % 3 === 0 ? 0 : 15);
        const byId: { k1?: string } = {};
        yield* together([
          Effect.map(w.removeById("alpha", "k1"), (result) => void (byId.k1 = result)),
          w.removeById("alpha", "k2"),
          seed % 2 === 0 ? w.replace("alpha", "round") : w.destroy("alpha", "round"),
          w.connect("k1"),
          w.connect("k2"),
        ]);
        w.crashing(0);
        for (const id of ["k1", "k2"]) {
          yield* repaired(w, id);
          consistent(w, seed, id);
        }
        // The server that joined by itself is out once the owner's removal went through, a second one if the first crashed.
        const again = yield* w.removeById("alpha", "k2");
        expect(`${seed}: ${again === "NotFound" || (again === "Removed" && seed % 3 !== 0)}`).toBe(`${seed}: true`);
        yield* repaired(w, "k2");
        consistent(w, seed, "k2");
        expect(`${seed}: ${memberOf(w, "alpha", "k2")}`).toBe(`${seed}: false`);
        // The managed instance's key went only with its instance's change, never by its id.
        expect(`${seed}: ${byId.k1}`).not.toBe(`${seed}: Removed`);
        const stored = w.slots.get("alpha round");
        const changed = !Managed.live(stored) || stored.generation > 1 || stored.desired === "Gone";
        // It is in exactly while it is the instance's key, which only a change that did not crash ended.
        expect(`${seed}: ${memberOf(w, "alpha", "k1")} ${slot(w)?.member?.id === "k1"}`).toBe(`${seed}: ${!changed} ${!changed}`);
      }
    })));

  it("keep a member in when it restarts and shows its spent token again", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Entered");
      expect(slot(w)?.enroll).toBeUndefined();
      expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Entered");
      expect(memberOf(w, "alpha", "k1")).toBe(true);
      const where = yield* repaired(w, "k1");
      expect(where).toBe("alpha");
      consistent(w, 1, "k1");
    })));

  it("refuse a key bound to one instance as another: it holds one at a time", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      w.ensure("alpha", "other");
      const token = yield* w.enroll("alpha", "round");
      const entered = yield* w.joinWithToken("alpha", "round", token, "k1");
      expect(entered._tag).toBe("Entered");
      const second = yield* w.enroll("alpha", "other");
      const before = w.state("k1").pointer;
      const refused = yield* w.joinWithToken("alpha", "other", second, "k1");
      // Refused before it moves anything, quietly as it is a member: still bound to round, its admission as it was,
      // and other's token still good for other's own key.
      expect(refused._tag).toBe("Entered");
      expect(w.state("k1").pointer).toEqual(before);
      const round = w.slots.get("alpha round");
      const other = w.slots.get("alpha other");
      expect(Managed.live(round) ? round.member?.id : undefined).toBe("k1");
      expect(Managed.live(other) ? other.member : "gone").toBeUndefined();
      expect(memberOf(w, "alpha", "k1")).toBe(true);
      // Asked past that check, as the join read the key before round bound it, admission refuses it.
      const grant = { labels: {}, instance: { name: "other", generation: 1, token: second } };
      expect((yield* w.joins.enter("k1", "alpha", grant))._tag).toBe("Fenced");
      const own = yield* w.joinWithToken("alpha", "other", second, "k2");
      expect(own._tag).toBe("Entered");
      expect(Managed.live(w.slots.get("alpha other")) ? w.slots.get("alpha other") : undefined).toMatchObject({ member: { id: "k2" } });
      expect(w.state("k2").pointer.leaving).toEqual([]);
      // Out of round, the key may be another's.
      yield* w.remove("alpha", "k1");
      expect(Managed.live(w.slots.get("alpha round")) && slot(w)?.member === undefined).toBe(true);
      consistent(w, 1, "k1");
    })));

  it("leave a token good for the next key when a key's join with it stopped before its admission", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      // k1 shows the token, and its join stops there, or at its admission, which every step of it fails.
      const shown = Managed.enrollment(w.slots.get("alpha round"), token, 0, undefined);
      expect(shown._tag).toBe("Enrolled");
      w.crashing(100);
      const cut = yield* Effect.exit(w.joinWithToken("alpha", "round", token, "k1"));
      w.crashing(0);
      expect(cut._tag).toBe("Failure");
      // The host's replacement shows the same token: it is in.
      expect((yield* w.joinWithToken("alpha", "round", token, "k2"))._tag).toBe("Entered");
      expect(slot(w)?.member?.id).toBe("k2");
      // Spent now: k1 stays out, and nothing of its join is left in the directory.
      expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Refused");
      yield* repaired(w, "k1");
      expect([memberOf(w, "alpha", "k1"), w.state("k1").pointer.network, w.state("k1").pointer.leaving]).toEqual([false, undefined, []]);
      consistent(w, 1, "k1");
      consistent(w, 1, "k2");
    })));

  it("forget a retired key once its directory is done with it, asked again by a later observation once it waited", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      yield* w.joinWithToken("alpha", "round", token, "k1");
      const epoch = w.state("k1").pointer.epoch;
      yield* w.destroy("alpha", "round");
      // The release stopped after the directory dropped the key and before it heard the network let it go, and the
      // key still has beta to leave.
      w.pointers.set("k1", { epoch, leaving: [{ network: "beta", epoch: 1 }, { network: "alpha", epoch }] });
      yield* w.observeGone("alpha", "round");
      // Pending: the network keeps it to ask again, the directory keeps its pointer.
      expect([w.forgotten.has("k1"), w.retiredKeys.get("alpha round")?.length, w.seats.has("alpha k1")]).toEqual([false, 1, true]);
      // Only alpha by that admission is left: alpha let it go already, so the directory forgets it with the next
      // observation, of any instance.
      w.pointers.set("k1", { epoch, leaving: [{ network: "alpha", epoch }] });
      w.ensure("alpha", "lobby");
      yield* w.observeGone("alpha", "lobby");
      expect(w.forgotten.has("k1")).toBe(false);
      w.later(Managed.askAgainAfter);
      yield* w.observeGone("alpha", "lobby");
      expect([w.forgotten.has("k1"), w.retiredKeys.get("alpha round")?.length, w.seats.has("alpha k1"), w.state("k1").pointer]).toEqual([true, 0, false, Membership.nowhere]);
    })));

  it("ask about a retired key the directory is not done with only after a while, so stuck keys never take every place of a scan", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      // More stuck keys than a scan asks about, retired before the one the directory is done with.
      const stuck = Array.map(Array.range(1, Managed.forgetAtOnce + 1), (n) => `stuck${n}`);
      let doneAt = 0;
      for (const id of [...stuck, "done"]) {
        w.ensure("alpha", id);
        const token = yield* w.enroll("alpha", id);
        yield* w.joinWithToken("alpha", id, token, id);
        const epoch = w.state(id).pointer.epoch;
        if (id === "done") doneAt = epoch;
        yield* w.destroy("alpha", id);
        // Each still has beta to leave, as its release stopped there, as its host sees it gone.
        w.pointers.set(id, { epoch, leaving: [{ network: "beta", epoch: 1 }] });
        yield* w.observeGone("alpha", id);
      }
      // The directory is done with one of them now; every one waited.
      w.pointers.set("done", { epoch: doneAt, leaving: [] });
      w.later(Managed.askAgainAfter);
      w.asked.length = 0;
      yield* w.observeGone("alpha", "stuck1");
      expect([w.asked.length, w.forgotten.has("done")]).toEqual([Managed.forgetAtOnce, false]);
      // The keys it was answered Pending for wait: the next scan reaches the rest, and the one the directory is done with.
      w.asked.length = 0;
      yield* w.observeGone("alpha", "stuck2");
      expect([w.asked, w.forgotten.has("done")]).toEqual([[`stuck${Managed.forgetAtOnce + 1}`, "done"], true]);
      // Once they waited, they are asked again.
      w.asked.length = 0;
      yield* w.observeGone("alpha", "stuck3");
      expect(w.asked).toEqual([]);
      w.later(Managed.askAgainAfter);
      yield* w.observeGone("alpha", "stuck3");
      expect(w.asked.length).toBe(Managed.forgetAtOnce);
    })));

  it("forget a retired key however its release and the observations interleave or fail, once all of them ran", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.ensure("alpha", "round");
        const token = yield* w.enroll("alpha", "round");
        expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Entered");
        w.crashing(seed % 3 === 0 ? 0 : 15);
        yield* together([w.destroy("alpha", "round"), w.observeGone("alpha", "round"), w.observeGone("alpha", "round"), w.connect("k1")]);
        w.crashing(0);
        // Each of them once more, without failures, finishes what failed: the directory and the network forgot the key.
        yield* w.destroy("alpha", "round");
        yield* repaired(w, "k1");
        yield* w.observeGone("alpha", "round");
        expect(`${seed}: ${w.forgotten.has("k1")} ${w.retiredKeys.get("alpha round")?.length}`).toBe(`${seed}: true 0`);
        expect(w.state("k1").pointer).toEqual(Membership.nowhere);
        // A release still under way as the key was forgotten may fence it again (`left:`), never more.
        const fence = w.seats.get("alpha k1");
        expect(`${seed}: ${fence === undefined || (fence.member === undefined && fence.left > 0)}`).toBe(`${seed}: true`);
        consistent(w, seed, "k1");
      }
    })));

  it("keep a restarted member in when it shows its spent token again, whatever interleaves or fails", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.ensure("alpha", "round");
        const token = yield* w.enroll("alpha", "round");
        expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Entered");
        // The instance restarts with its key on its volume, more than once at a time, and its channel connects again.
        w.crashing(seed % 3 === 0 ? 0 : 20);
        yield* together([w.joinWithToken("alpha", "round", token, "k1"), w.joinWithToken("alpha", "round", token, "k1"), w.connect("k1"), w.connect("k1")]);
        w.crashing(0);
        expect(`${seed}: ${yield* repaired(w, "k1")} ${slot(w)?.member?.id}`).toBe(`${seed}: alpha k1`);
        consistent(w, seed, "k1");
      }
    })));

  it("refuse a token once it ran out, and let the key in with the host's next one", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      const expiresAt = slot(w)?.enroll?.expiresAt ?? 0;
      expect(expiresAt).toBeGreaterThan(Managed.enrollFor);
      expect((yield* w.joinWithToken("alpha", "round", token, "k1", expiresAt))._tag).toBe("Refused");
      expect(memberOf(w, "alpha", "k1")).toBe(false);
      const next = yield* w.enroll("alpha", "round");
      expect((yield* w.joinWithToken("alpha", "round", next, "k1", expiresAt))._tag).toBe("Entered");
      expect(slot(w)?.member?.id).toBe("k1");
      consistent(w, 1, "k1");
    })));

  it("refuse a token once its instance is deleted, also as the next instance by its name", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      yield* w.destroy("alpha", "round");
      expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Refused");
      // Gone for good once its host saw it gone: the name starts over at a later generation, with tokens of its own.
      yield* w.observeGone("alpha", "round");
      expect(w.slots.get("alpha round")).toEqual({ name: "round", gone: true, generation: 1, resourceVersion: expect.any(Number) });
      w.ensure("alpha", "round");
      expect(slot(w)?.generation).toBe(2);
      expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Refused");
      const next = yield* w.enroll("alpha", "round");
      expect((yield* w.joinWithToken("alpha", "round", next, "k1"))._tag).toBe("Entered");
      expect([slot(w)?.member?.id, memberOf(w, "alpha", "k1")]).toEqual(["k1", true]);
      consistent(w, 1, "k1");
    })));

  it("refuse a managed instance's key that joins again by an invite or a trust rule, and keep it bound", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Entered");
      // The join route leaves it as it is: the invite stays unused, and the directory keeps its admission.
      const before = w.state("k1").pointer;
      w.invite("alpha", "hub");
      expect((yield* w.joinWithInvite("alpha", "hub", "k1"))._tag).toBe("Entered");
      expect([w.invites.get("hub")?.usedBy, w.state("k1").pointer]).toEqual([undefined, before]);
      // A join that came past that check, as `bound` was read before the key was bound, is refused at admission.
      expect((yield* w.joins.enter("k1", "alpha", { labels: {}, invite: "hub" }))._tag).toBe("Fenced");
      w.rules.add("alpha issuer k1");
      expect((yield* w.joins.enter("k1", "alpha", { labels: { stage: "lobby" }, rule: { issuer: "issuer", subject: "k1" } }))._tag).toBe("Fenced");
      // Still the instance's one key, as the instance it was admitted as.
      expect([slot(w)?.member?.id, w.seats.get("alpha k1")?.member?.instance]).toEqual(["k1", { name: "round", generation: 1 }]);
      const where = yield* repaired(w, "k1");
      expect(where).toBe("alpha");
      consistent(w, 1, "k1");
    })));

  it("forget a key retired from an instance without volume only once that generation is gone, and never let it in as that instance again, whatever interleaves or fails", () =>
    run(Effect.gen(function* () {
      for (const seed of seeds) {
        const w = world(seed);
        w.ensure("alpha", "round");
        const token = yield* w.enroll("alpha", "round");
        expect((yield* w.joinWithToken("alpha", "round", token, "k1"))._tag).toBe("Entered");
        const grant = { labels: {}, instance: { name: "round", generation: 1, token } };
        w.crashing(seed % 3 === 0 ? 0 : 15);
        yield* together([
          seed % 2 === 0 ? w.replace("alpha", "round") : w.destroy("alpha", "round"),
          w.observeGone("alpha", "round"),
          w.observeGone("alpha", "round"),
          w.joinWithToken("alpha", "round", token, "k1"),
          w.joins.enter("k1", "alpha", grant),
          w.connect("k1"),
        ]);
        w.crashing(0);
        yield* w.destroy("alpha", "round");
        yield* w.observeGone("alpha", "round");
        yield* repaired(w, "k1");
        consistent(w, seed, "k1");
        // Gone with its instance. A join of it still under way when it was forgotten may leave records of its own
        // admission behind (a pointer, `left:`), never a membership.
        expect(`${seed}: ${memberOf(w, "alpha", "k1")}`).toBe(`${seed}: false`);
        // An observation without failures finishes what one that failed between its steps left.
        expect(`${seed}: ${w.retiredKeys.get("alpha round")?.length ?? 0}`).toBe(`${seed}: 0`);
        // The token it was enrolled with never lets it in again.
        expect(`${seed}: ${(yield* w.joins.enter("k1", "alpha", grant))._tag}`).toBe(`${seed}: Fenced`);
        expect(`${seed}: ${(yield* w.joinWithToken("alpha", "round", token, "k1"))._tag}`).toBe(`${seed}: Refused`);
        yield* repaired(w, "k1");
        consistent(w, seed, "k1");
      }
      // Without failures, every run forgets it.
      const w = world(3);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      yield* w.joinWithToken("alpha", "round", token, "k1");
      yield* w.destroy("alpha", "round");
      expect(w.forgotten.has("k1")).toBe(false);
      yield* w.observeGone("alpha", "round");
      expect([w.forgotten.has("k1"), w.seats.has("alpha k1"), w.state("k1").pointer]).toEqual([true, false, Membership.nowhere]);
    })));

  it("keep a managed instance's key in its network: another network's invite or token never takes it out of its instance", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      w.ensure("beta", "round");
      const token = yield* w.enroll("alpha", "round");
      yield* w.joinWithToken("alpha", "round", token, "k1");
      const before = w.state("k1").pointer;
      w.invite("beta", "to-beta");
      expect((yield* w.joinWithInvite("beta", "to-beta", "k1"))._tag).toBe("Refused");
      const betas = yield* w.enroll("beta", "round");
      expect((yield* w.joinWithToken("beta", "round", betas, "k1"))._tag).toBe("Refused");
      // Nothing moved: still round's key in alpha, the invite and beta's token unused, for other servers.
      expect([w.state("k1").pointer, slot(w)?.member?.id, memberOf(w, "alpha", "k1"), w.invites.get("to-beta")?.usedBy]).toEqual([before, "k1", true, undefined]);
      expect((yield* w.joinWithToken("beta", "round", betas, "k2"))._tag).toBe("Entered");
      consistent(w, 1, "k1");
      consistent(w, 1, "k2");
    })));

  it("unbind the instance when its network lets the key go, so its host can enroll a new one", () =>
    run(Effect.gen(function* () {
      const w = world(1);
      w.ensure("alpha", "round");
      const token = yield* w.enroll("alpha", "round");
      yield* w.joinWithToken("alpha", "round", token, "k1");
      // Taken out by its id (`mk instances delete <id>` refuses a managed instance's key; a network's removal, as
      // when it distrusts the rule, is the same step): round is free, for the host to enroll a new key.
      yield* w.remove("alpha", "k1");
      expect(slot(w)?.member).toBeUndefined();
      const next = yield* w.enroll("alpha", "round");
      expect((yield* w.joinWithToken("alpha", "round", next, "k2"))._tag).toBe("Entered");
      consistent(w, 1, "k1");
      consistent(w, 1, "k2");
    })));
});
