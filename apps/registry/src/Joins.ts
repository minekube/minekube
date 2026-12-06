/**
 * The steps between the `Directory` and the `Network` objects that put a key into a network and take it out, for
 * the Worker, which calls one object per step. Generic over the objects, so tests run them against records in memory,
 * interleaved and failing at any step.
 */
import { Cause, Clock, Effect, type Record } from "effect";
import type { Leaving } from "./Membership.ts";

/** What a network admits a key with: the labels it gives, and the trust rule that let it in, if one did. */
export interface Grant {
  readonly labels: Record.ReadonlyRecord<string, string>;
  readonly rule?: { readonly issuer: string; readonly subject: string };
}

/** What a network answers an admission: admitted, no rule any more, or an older admission than one it knows (`floor`). */
export type Admission = { readonly _tag: "Admitted" } | { readonly _tag: "NoRule" } | { readonly _tag: "Stale"; readonly floor: number };

/** The `Directory` steps of a join, by key (`Membership` says what each does). */
export interface Directory<E, R> {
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
}

/** Whether a failure is more than an interruption, which a best-effort step lets through. */
const failed = <E>(cause: Cause.Cause<E>) => !Cause.hasInterruptsOnly(cause);

/** How often a network that keeps failing to let a key go is logged, per network and key. */
const warnEvery = 60_000;

/** The steps over `directory`, and `network` by its name. */
export const make = <E, R>({ directory, network }: { readonly directory: () => Directory<E, R>; readonly network: (name: string) => Network<E, R> }) => {
  const warned = new Map<string, number>();

  /** Logs, at most once a minute per network and key, that `name` failed to let `id` go. */
  const stuck = (id: string, name: string, cause: Cause.Cause<E>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const key = `${name} ${id}`;
      if (now - (warned.get(key) ?? Number.NEGATIVE_INFINITY) < warnEvery) return;
      warned.set(key, now);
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
   * showed (its digest). A step that fails leaves the rest on the key's leaving list, finished by its next connection,
   * request or join. `NoRule` when the trust rule that let it in was removed in the meantime, `Stale` when a join of
   * the same key at the same time came after this one.
   */
  const enter = Effect.fnUntraced(function* (id: string, name: string, grant: Grant, invite?: string) {
    const begun = yield* directory().begin(id, name, invite);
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
      // A failed join of the network the key is in keeps it there, by its earlier admission.
      if (!begun.same) yield* release(id, name, epoch);
      return { _tag: admission._tag };
    }
    return (yield* directory().admitted(id, name, epoch)) ? { _tag: "Entered" as const } : { _tag: "Stale" as const };
  });

  return { settle, settled, release, enter };
};
