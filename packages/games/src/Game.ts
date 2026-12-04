/// <reference types="@minekube/paper" />
import { Cause, Context, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { type Component, Renderer, Subscription, type View } from "effect/ui";
import { currentHost, type EventPriority } from "./host.ts";
import { Paper } from "./Paper.ts";
import * as Recording from "./Recording.ts";
import * as ServerHost from "./ServerHost.ts";

/** Any event class the server can register a listener for, by its binary Java name. */
export type EventName = keyof JavaEvents;

export interface ListenOptions {
  readonly priority?: EventPriority;
  readonly ignoreCancelled?: boolean;
}

/**
 * Handles `event` while the surrounding Scope is open. The handler runs synchronously on the
 * server thread inside Paper's dispatch, so it can cancel or change the event.
 */
export const on = <K extends EventName, E, R>(
  event: K,
  handler: (event: JavaEvents[K]) => Effect.Effect<void, E, R>,
  options: ListenOptions = {},
): Effect.Effect<void, never, Paper | Scope.Scope | R> =>
  Effect.gen(function* () {
    const { host } = yield* Paper;
    const run = Effect.runSyncWith(yield* Effect.context<R>());
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        host.listen(event, options.priority ?? "NORMAL", options.ignoreCancelled ?? false, (value) => {
          run(handler(value as JavaEvents[K]).pipe(Effect.orDie));
        })
      ),
      (subscription) => Effect.sync(() => subscription.close()),
    );
  });

export interface EventOptions extends ListenOptions {
  /** Cancels the event whenever it becomes a message, before `update` runs, in the same tick. */
  readonly cancel?: boolean;
  /** Tells two subscriptions to the same event class apart. */
  readonly key?: string;
}

/**
 * A Subscription that turns a Paper event into a component message. `toMessage` runs
 * synchronously inside Paper's dispatch with the latest declaration, so it can read the Model
 * it was declared with; `undefined` ignores the event. The message's `update`, and the Commands
 * it issues up to their first wait, run before Paper continues.
 */
export const event = <K extends EventName, Msg>(
  eventClass: K,
  toMessage: (event: JavaEvents[K]) => Msg | undefined,
  options: EventOptions = {},
): Subscription.Subscription<Msg, Paper> =>
  Subscription.direct<(event: JavaEvents[K]) => Msg | undefined, Msg, Paper>(
    eventClass,
    options.key,
    toMessage,
    (context, controls) => {
      const { host } = Context.get(context, Paper);
      const subscription = host.listen(
        eventClass,
        options.priority ?? "NORMAL",
        options.ignoreCancelled ?? false,
        (value) =>
          controls.enter((latest) => {
            const event = value as JavaEvents[K];
            const message = latest(event);
            if (message === undefined) return;
            controls.emit(
              message,
              options.cancel === true
                ? () => (event as unknown as org.bukkit.event.Cancellable).setCancelled(true)
                : undefined,
            );
          }),
      );
      return () => subscription.close();
    },
  );

/**
 * Mounts an Effect UI component as the game, with its message log recorded (see `Recording`).
 * Runs until the revision stops; then the component unmounts and the recording is completed.
 */
export const mount = <Name extends string, Props, Model, Msg, Events, R, V extends View.Elements>(
  root: Component.Members<Name, Props, Model, Msg, Events, R, V, any>,
  props: Component.PropsInput<Props, never, never>,
): Effect.Effect<never, never, Exclude<R, Renderer.Renderer> | Paper> =>
  Effect.scoped(Effect.andThen(Renderer.mount(root, props, ServerHost.container()), Effect.never)).pipe(
    Effect.provide(Layer.mergeAll(Renderer.layer(ServerHost.host), Recording.layer)),
  ) as never;

/** A game bundle's entry, as the runtime calls it. */
export interface Game {
  start(): void;
  stop(): string | undefined;
}

/**
 * Defines a game from an Effect program. The program runs once per revision, until it ends or
 * the revision stops. Everything it acquires in its Scope (listeners, fibers, Layers) is
 * released when the revision stops.
 */
export const make = <E>(program: Effect.Effect<unknown, E, Paper | Scope.Scope>): Game => {
  let running: { readonly scope: Scope.Closeable; readonly fiber: Fiber.Fiber<unknown, unknown> } | undefined;
  return {
    start() {
      const host = currentHost();
      const scope = Effect.runSync(Scope.make());
      const fiber = Effect.runFork(program.pipe(
        Scope.provide(scope),
        Effect.provideService(Paper, Paper.of({ host, server: host.getServer(), plugin: host.getPlugin() })),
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
