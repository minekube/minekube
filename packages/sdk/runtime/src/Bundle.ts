import { Connector } from "@minekube/network/Connector";
import { Cause, Context, Effect, Exit, Fiber, Scope } from "effect";
import { currentHost, type Host } from "./host.ts";
import { connector } from "./Instance.ts";

/**
 * A bundle's entry, as the runtime calls it. `P` is the platform it is for (`Paper.make` gives a `Bundle<"paper">`), a
 * type only: a stack that declares the bundle for another platform does not compile (`@minekube/alchemy`).
 */
export interface Bundle<P extends string = string> {
  start(): void;
  stop(): string | undefined;
  readonly "~platform"?: P;
}

/**
 * Runs an Effect program as a bundle: once per revision, until it ends or the revision stops.
 * Everything it acquires in its Scope (listeners, fibers, Layers) is released when the revision
 * stops. `services` turns the platform's host into the services the program needs; every program also has the
 * server's `Connector`, which `Instances.layerSelf` reaches the Minekube API through.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds the runtime's entry object from the platform's services and the program; there is no subject to pipe.
export const make = <H extends Host, R, E>(
  services: (host: H) => Context.Context<R>,
  program: Effect.Effect<unknown, E, R | Connector | Scope.Scope>,
  // For every platform until its SDK names it: `Paper.make` gives it as a `Bundle<"paper">`.
): Bundle<never> => {
  let running: { readonly scope: Scope.Closeable; readonly fiber: Fiber.Fiber<unknown, unknown> } | undefined;
  return {
    start() {
      const host = currentHost<H>();
      const scope = Scope.makeUnsafe();
      const fiber = Effect.runFork(program.pipe(
        Scope.provide(scope),
        Effect.provideContext(Context.add(services(host), Connector, connector)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(() => host.report(Cause.pretty(cause)))
        ),
      ));
      running = { scope, fiber };
    },
    stop() {
      if (running === undefined) return undefined;
      const { scope, fiber } = running;
      running = undefined;
      const exit = Effect.runSyncExit(Effect.andThen(Fiber.interrupt(fiber), Scope.close(scope, Exit.void)));
      if (Exit.isFailure(exit)) currentHost().report(`stop: ${Cause.pretty(exit.cause)}`);
      return undefined;
    },
  };
};
