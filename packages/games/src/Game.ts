/// <reference types="@minekube/paper" />
import { Bundle, Mount } from "@minekube/runtime";
import { Context, Effect, type Scope } from "effect";
import { dual } from "effect/Function";
import { type Component, Subscription } from "effect/ui";
import type { EventPriority, GameHost } from "./host.ts";
import * as Minecraft from "./Minecraft.ts";
import { Paper } from "./Paper.ts";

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
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the event type comes from the first argument, so a data-last form could not infer the handler's event
export const on = <K extends EventName, E, R>(
  event: K,
  handler: (event: JavaEvents[K]) => Effect.Effect<void, E, R>,
  options: ListenOptions = {},
): Effect.Effect<void, never, Paper | Scope.Scope | R> =>
  Effect.gen(function* () {
    const { host } = yield* Paper;
    const context = yield* Effect.context<R>();
    const run = Effect.runSyncWith(context);
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        host.listen(event, options.priority ?? "NORMAL", options.ignoreCancelled ?? false, (value) => {
          run(handler(value).pipe(Effect.orDie));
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
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the event type comes from the first argument, so a data-last form could not infer `toMessage`'s event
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
        (event) =>
          controls.enter((latest) => {
            const message = latest(event);
            if (message === undefined) return;
            controls.emit(
              message,
              options.cancel === true
                ? () => {
                  if (!(event instanceof Java.type("org.bukkit.event.Cancellable"))) throw new Error(`${eventClass} cannot be cancelled`);
                  event.setCancelled(true);
                }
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
 * A game that fails starts over from `init` and the failure is reported (see `Supervisor`).
 */
export const mount: {
  <Props>(props: Props): <Events, R>(game: Component.Mountable<Props, Events, R>) => Effect.Effect<never, never, Mount.Requires<R> | Paper>;
  <Props, Events, R>(game: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | Paper>;
} = dual(2, <Props, Events, R>(game: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | Paper> =>
  Effect.gen(function* () {
    const { host, plugin } = yield* Paper;
    return yield* Mount.mount({
      define: Minecraft.component,
      elements: Minecraft.vocabulary.name,
      component: game,
      props,
      host,
      recordings: plugin.getDataFolder().toPath().resolve("recordings"),
      wireHost: "server",
    });
  }));

/**
 * Defines a game from an Effect program. The program runs once per revision, until it ends or
 * the revision stops. Everything it acquires in its Scope (listeners, fibers, Layers) is
 * released when the revision stops.
 */
export const make = <E>(program: Effect.Effect<unknown, E, Paper | Scope.Scope>): Bundle.Bundle =>
  Bundle.make((host: GameHost) => Context.make(Paper, Paper.of({ host, server: host.getServer(), plugin: host.getPlugin() })), program);
