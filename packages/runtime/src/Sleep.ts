/**
 * Sleep when empty, a policy on Minekube's primitives rather than one of them: a managed instance stops itself through
 * the Minekube API once no player has been on it for a while, and a player's login wakes it again, as the relay wakes
 * a stopped instance it routes a login to (`wake: "onRoute"`, the default). `sleepWhenEmpty` of `@minekube/paper` and
 * `@minekube/minestom` counts its server's players for it. It is plain code on `Instance.self` and `Instances`: copy
 * it into a project to change it.
 */
import { Instances } from "@minekube/network/InstancesClient";
import { Clock, Duration, Effect, Option } from "effect";
import * as Instance from "./Instance.ts";

/** How often it counts the players. */
export const every = Duration.seconds(10);

/**
 * Stops this managed instance once `players` has counted none for `after`. `players` is how many were on since it
 * last counted, those who came and went in between included; it counts every 10 s on the bundle's thread, which on
 * Paper is the server thread.
 *
 * - It stops the instance only as it was when the server became empty (`ifRevision`): one that someone changed
 *   meanwhile (started, woke, relabeled, replaced) keeps running, and the time starts over.
 * - The API refuses while the instance's connector reports players (`Occupied`), one logging in, say: the time
 *   starts over.
 * - A player who came while it stopped the instance starts it again, unless someone changed it since.
 * - On a server that is no managed instance (it joined its network itself, or runs no connector) it does nothing and
 *   ends at once.
 *
 * A failure of the API is logged and ends nothing: it tries again once the server has been empty for `after` again.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the instance it stops is the server's own, which it finds itself; there is no subject to pipe.
export const whenEmpty = (after: Duration.Input, players: Effect.Effect<number>): Effect.Effect<void, never, Instances> =>
  Effect.gen(function* () {
    // A woken server's bundles start before its connector has heard from the API: `self` waits for it, then again.
    const self = yield* Effect.option(Effect.retry(Instance.self, { while: (error) => error._tag === "SelfUnknown" }));
    if (Option.isNone(self)) return;
    const { name } = self.value;
    const instances = yield* Instances;
    const idle = Duration.fromInputUnsafe(after);
    const warn = (failed: string) => (error: { readonly message: string }) => Effect.logWarning(`${name} ${failed}: ${error.message}`);

    /** The instance's revision while it is to run; none once it is to stop, or when the API did not answer. */
    const running = instances.get(name).pipe(
      Effect.map((record) => (record._tag === "Managed" && record.desired === "Running" ? Option.some(record.revision) : Option.none())),
      Effect.catch((error) => Effect.as(warn("could not be read")(error), Option.none<number>())),
    );

    /** Starts the instance again, unless someone changed it after it stopped (at `revision`). */
    const wake = (revision: number) =>
      instances.set(name, { desired: "Running", ifRevision: revision }).pipe(
        Effect.andThen(Effect.logInfo(`${name} is awake again: a player came while it went to sleep`)),
        Effect.catch((error) => (error._tag === "Conflict" ? Effect.void : warn("did not wake again")(error))),
      );

    /** Stops the instance if it is still at `revision`, and wakes it again if a player came meanwhile. */
    const goToSleep = (revision: number) =>
      instances.set(name, { desired: "Stopped", ifRevision: revision }).pipe(
        Effect.tap(() => Effect.logInfo(`${name} goes to sleep: no player for ${Duration.format(idle)}`)),
        Effect.flatMap((stopped) => Effect.flatMap(players, (count) => (count === 0 ? Effect.void : wake(stopped.revision)))),
        // Changed since the server became empty, or players are logging in: the time starts over.
        Effect.catch((error) => (error._tag === "Conflict" || error._tag === "Occupied" ? Effect.void : warn("did not go to sleep")(error))),
      );

    // Since when the server is empty, and the instance's revision then.
    let empty: { readonly since: number; readonly revision: Option.Option<number> } | undefined;
    while (true) {
      yield* Effect.sleep(every);
      if ((yield* players) > 0) {
        empty = undefined;
        continue;
      }
      const now = yield* Clock.currentTimeMillis;
      if (empty === undefined) {
        empty = { since: now, revision: yield* running };
      } else if (now - empty.since >= Duration.toMillis(idle)) {
        if (Option.isSome(empty.revision)) yield* goToSleep(empty.revision.value);
        empty = undefined;
      }
    }
  });
