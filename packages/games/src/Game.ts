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

export interface CommandOptions {
  /** What `/help` says the command does. */
  readonly description?: string;
  /** How the command is used, as `/help` shows it, such as `/browse <url>`. */
  readonly usage?: string;
  readonly aliases?: ReadonlyArray<string>;
  /**
   * What to suggest for the argument being typed, given the arguments so far, the last one as far as it is typed.
   * Without it, the command suggests nothing.
   */
  readonly suggest?: (sender: org.bukkit.command.CommandSender, args: ReadonlyArray<string>) => ReadonlyArray<string>;
}

/**
 * A Subscription that makes `/name` a server command while it runs, one of the server's own: players see it in
 * their command list and get its suggestions as they type, and the console and RCON can run it too. Each run becomes
 * a message by `toMessage`, with the latest declaration, on the server thread; `undefined` ignores it. If the name
 * is taken, `/<game id>:<name>` still is the command. Stopping the Subscription, as a new revision does, takes the
 * command away again.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- it makes a Subscription, from a name: there is no value to pipe into it
export const command = <Msg>(
  name: string,
  toMessage: (sender: org.bukkit.command.CommandSender, args: ReadonlyArray<string>) => Msg | undefined,
  options: CommandOptions = {},
): Subscription.Subscription<Msg, Paper> =>
  Subscription.direct<
    { readonly toMessage: typeof toMessage; readonly suggest: CommandOptions["suggest"] },
    Msg,
    Paper
  >(
    `command ${name}`,
    undefined,
    { toMessage, suggest: options.suggest },
    (context, controls) => {
      const { host } = Context.get(context, Paper);
      const subscription = host.command(
        name,
        options.description ?? "",
        options.usage ?? `/${name}`,
        options.aliases ?? [],
        (sender, args) =>
          controls.enter((latest) => {
            const message = latest.toMessage(sender, Java.from(args));
            if (message !== undefined) controls.emit(message);
          }),
        (sender, args) => {
          let suggestions: ReadonlyArray<string> = [];
          controls.enter((latest) => {
            suggestions = latest.suggest?.(sender, Java.from(args)) ?? [];
          });
          return suggestions;
        },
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
