/**
 * The steps between the `Directory` and the `Network` objects that put a key into a network and take it out, for
 * the Worker, which calls one object per step. Generic over the objects, so tests run them against records in memory,
 * interleaved and failing at any step.
 */
import { Cause, Clock, Effect, type Record } from "effect";
import * as Membership from "./Membership.ts";
import type { Admission, Leaving, Standing } from "./Membership.ts";

/**
 * What a network admits a key with: the labels it gives, and the role that let it in (`oidc:<rule id>` or `servers:<network>`, a `join` of
 * the network) or the digest of the invite it showed, if either did, or the managed instance it enrolled for with a token (`Managed.enrollment`), which
 * the network fences (`Membership.fits`).
 */
export interface Grant {
  readonly labels: Record.ReadonlyRecord<string, string>;
  readonly rule?: string;
  readonly invite?: string;
  readonly instance?: { readonly name: string; readonly generation: number; readonly token: string };
}

/** The `Directory` steps of a join, by key (`Membership` says what each does). */
export interface Directory<E, R> {
  readonly locate: (id: string) => Effect.Effect<{ readonly network?: string | undefined; readonly epoch: number; readonly admitted?: boolean | undefined }, E, R>;
  readonly begin: (id: string, network: string, invite?: string) => Effect.Effect<{ readonly epoch: number; readonly leaving: ReadonlyArray<Leaving>; readonly same: boolean }, E, R>;
  readonly rebase: (id: string, network: string, epoch: number, floor: number) => Effect.Effect<number | undefined, E, R>;
  readonly admitted: (id: string, network: string, epoch: number) => Effect.Effect<boolean, E, R>;
  readonly drop: (id: string, network: string, epoch: number) => Effect.Effect<ReadonlyArray<Leaving>, E, R>;
  readonly left: (id: string, network: string, epoch: number) => Effect.Effect<void, E, R>;
}

/** The `Network` steps of a join, by key. */
export interface Network<E, R> {
  readonly admit: (id: string, grant: Grant, epoch: number) => Effect.Effect<Admission, E, R>;
  readonly leave: (id: string, epoch: number, reason: string) => Effect.Effect<void, E, R>;
  readonly held: (id: string, epoch: number) => Effect.Effect<{ readonly standing: Standing; readonly bound: boolean }, E, R>;
}

/** Whether a failure is more than an interruption, which a best-effort step lets through. */
const failed = <E>(cause: Cause.Cause<E>) => !Cause.hasInterruptsOnly(cause);

/** How often a network that keeps failing to let a key go is logged, per network and key. */
const warnEvery = 60_000;

/** How many networks and keys the warnings remember; past it, the oldest is forgotten. */
const warnedAtMost = 1024;

/** The steps over `directory`, and `network` by its name. */
export const make = <E, R>({ directory, network }: { readonly directory: () => Directory<E, R>; readonly network: (name: string) => Network<E, R> }) => {
  const warned = new Map<string, number>();

  /** Logs, at most once a minute per network and key, that `name` failed to let `id` go. */
  const stuck = (id: string, name: string, cause: Cause.Cause<E>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const key = `${name} ${id}`;
      if (now - (warned.get(key) ?? Number.NEGATIVE_INFINITY) < warnEvery) return;
      // Latest last, so the first is the oldest.
      warned.delete(key);
      warned.set(key, now);
      for (const oldest of warned.keys()) {
        if (warned.size <= warnedAtMost) break;
        warned.delete(oldest);
      }
      yield* Effect.logWarning(`The network ${name} failed to let ${id} go; ${id} joins no network until it does, on its next connection or join`, cause);
    });

  /**
   * Has each network on the key's leaving list let it go by its admission there, and takes it off the list. A step
   * that fails stays on the list, for the key's next connection, request or join.
   */
  const settle = (id: string, leaving: ReadonlyArray<Leaving>) =>
    Effect.forEach(leaving, ({ network: name, epoch }) =>
      network(name).leave(id, epoch, "Moved to another network").pipe(
        Effect.andThen(directory().left(id, name, epoch)),
        Effect.tapCause((cause) => (failed(cause) ? stuck(id, name, cause) : Effect.void)),
      ), { concurrency: 1, discard: true });

  /** `settle`, where a step that fails waits for the next connection or request. */
  const settled = (id: string, leaving: ReadonlyArray<Leaving>) => settle(id, leaving).pipe(Effect.catchCauseIf(failed, () => Effect.void));

  /**
   * Takes the key `id` out of `network`, which let it go by the admission `epoch` or never admitted it by that one,
   * unless the directory points it elsewhere by now: its instance waits for a network when it connects again.
   */
  const release = (id: string, name: string, epoch: number) =>
    directory().drop(id, name, epoch).pipe(
      Effect.flatMap((leaving) => settled(id, leaving)),
      Effect.catchCauseIf(failed, (cause) => Effect.logWarning(`The directory still sends ${id} to ${name}; it stops when the key connects`, cause)),
    );

  /**
   * Puts the key `id` into `network` with `grant`, out of any network it was in. The directory points it there by a
   * new admission first, the commit point; then every network it was in lets it go, and only then the new one admits
   * it, so it is in at most one key set; then the directory sends a waiting instance on and uses up the invite it
   * showed (`grant.invite`). A step that fails leaves the rest on the key's leaving list, finished by its next
   * connection, request or join. `NoRule` when the `join` that let it in was taken back in the meantime, `Spent` when
   * the network let the key go by that invite already, `Stale` when a join of the same key at the same time came after
   * this one, `Fenced` when the managed instance it enrolled for moved to another generation or bound another key.
   */
  const enter = Effect.fnUntraced(function* (id: string, name: string, grant: Grant) {
    const begun = yield* directory().begin(id, name, grant.invite);
    yield* settle(id, begun.leaving);
    let epoch = begun.epoch;
    let admission = yield* network(name).admit(id, grant, epoch);
    // The network knows a later admission than the directory gave, as after the directory lost its records: once
    // more, after that one, unless another join of the key came meanwhile.
    if (admission._tag === "Stale") {
      const rebased = yield* directory().rebase(id, name, epoch, admission.floor);
      if (rebased !== undefined) {
        epoch = rebased;
        admission = yield* network(name).admit(id, grant, epoch);
      }
    }
    if (admission._tag !== "Admitted") {
      // A failed join of the network the key is in keeps it there, by its earlier admission, unless the network let
      // it go by the invite it showed: then the key is out, and so is the invite.
      if (!begun.same || admission._tag === "Spent") yield* release(id, name, epoch);
      return { _tag: admission._tag };
    }
    return (yield* directory().admitted(id, name, epoch)) ? { _tag: "Entered" as const } : { _tag: "Stale" as const };
  });

  /**
   * Before a join of `name` by the key `id`, as `Membership.rejoin` says for where the directory points it: a key the
   * network let go, which the directory still points there, is taken out first, so nothing of that admission (its
   * invite) lets it in again. Whether a refusal of the join leaves the key as it is (`quiet`), as it is a member, and
   * whether it is a member as a managed instance's key (`bound`), which only its instance's token moves: the join
   * route leaves it as it is for anything else it shows, before that uses up an invite or gives it a new admission.
   * The network a key is a managed instance's key in, if another (`owner`): it belongs to that network, so the join
   * route refuses it before it moves anything, and its instance never loses it that way.
   */
  const ahead = Effect.fnUntraced(function* (id: string, name: string) {
    const located = yield* directory().locate(id);
    if (located.network === undefined) return { quiet: false, bound: false, owner: undefined };
    const held = yield* network(located.network).held(id, located.epoch);
    if (located.network !== name) return { quiet: false, bound: false, owner: held.bound ? located.network : undefined };
    const decided = Membership.rejoin(held.standing);
    if (decided.release) yield* release(id, name, located.epoch);
    return { quiet: decided.quiet, bound: held.bound, owner: undefined };
  });

  /**
   * The key's channel is with its network as a member by the admission it was located by. If the directory never
   * heard that the network admitted it, as when a join failed at its last step, it does now: its invite is used up.
   */
  const confirm = (id: string, located: { readonly network?: string | undefined; readonly epoch: number; readonly admitted?: boolean | undefined }) =>
    located.network === undefined || located.admitted === true
      ? Effect.void
      : directory().admitted(id, located.network, located.epoch).pipe(
        Effect.asVoid,
        Effect.catchCauseIf(failed, (cause) => Effect.logWarning(`The directory missed that ${located.network} admitted ${id}; it hears it on the key's next connection`, cause)),
      );

  return { settle, settled, release, enter, ahead, confirm };
};
