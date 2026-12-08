/// <reference types="@minekube/paper-types" />
import type { Connector } from "@minekube/network/Connector";
import { Bundle, Mount } from "@minekube/runtime";
import { Context, Effect, type Scope } from "effect";
import { dual } from "effect/Function";
import { Component, Subscription, type View } from "effect/ui";
import type { EventPriority, PaperHost } from "./host.ts";
import { PaperServer } from "./PaperServer.ts";

/** Any event class the server can register a listener for, by its binary Java name. */
export type EventName = keyof JavaEvents;

export interface ListenOptions {
  /**
   * When the handler runs among the server's listeners, `NORMAL` by default. A game that only observes that something
   * happened (a block placed, a player who moved) listens at `MONITOR`, after every plugin, spawn protection included,
   * had its say; one that decides the outcome (cancels, changes the event) listens earlier.
   */
  readonly priority?: EventPriority;
  /**
   * Whether an event that is cancelled by then still reaches the handler: by default it does not (`true`), since a
   * cancelled event did not happen, such as a block place that spawn protection refused. `false` hears it anyway.
   */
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
): Effect.Effect<void, never, PaperServer | Scope.Scope | R> =>
  Effect.gen(function* () {
    const { host } = yield* PaperServer;
    const context = yield* Effect.context<R>();
    const run = Effect.runSyncWith(context);
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        host.listen(event, options.priority ?? "NORMAL", options.ignoreCancelled ?? true, (value) => {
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
): Subscription.Subscription<Msg, PaperServer> =>
  Subscription.direct<(event: JavaEvents[K]) => Msg | undefined, Msg, PaperServer>(
    eventClass,
    options.key,
    toMessage,
    (context, controls) => {
      const { host } = Context.get(context, PaperServer);
      // oxlint-disable-next-line minekube/java-type -- this module also loads in bun test, where GraalJS's Java is missing; once per subscription, on the server
      const Cancellable = Java.type("org.bukkit.event.Cancellable");
      const subscription = host.listen(
        eventClass,
        options.priority ?? "NORMAL",
        options.ignoreCancelled ?? true,
        (event) =>
          controls.enter((latest) => {
            const message = latest(event);
            if (message === undefined) return;
            controls.emit(
              message,
              options.cancel === true
                ? () => {
                  if (!(event instanceof Cancellable)) throw new Error(`${eventClass} cannot be cancelled`);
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
  /**
   * The permission a sender needs, such as `koth.admin`: a player without it does not see the command in their
   * command list and gets no suggestions, and running it anyway is refused with the server's no-permission message
   * before `toMessage` runs. Operators, the console and RCON have every permission a permissions plugin does not take
   * away; any plugin that manages permissions (LuckPerms) can grant it. Without it, everyone may run the command.
   */
  readonly permission?: string;
}

/**
 * A Subscription that makes `/name` a server command while it runs, one of the server's own: players see it in
 * their command list and get its suggestions as they type, and the console and RCON can run it too. Each run becomes
 * a message by `toMessage`, with the latest declaration, on the server thread; `undefined` ignores it. If the name
 * is taken, `/<game id>:<name>` still is the command. With a `permission`, only senders who have it see and run it.
 * Stopping the Subscription, as a new revision does, takes the command away again.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- it makes a Subscription, from a name: there is no value to pipe into it
export const command = <Msg>(
  name: string,
  toMessage: (sender: org.bukkit.command.CommandSender, args: ReadonlyArray<string>) => Msg | undefined,
  options: CommandOptions = {},
): Subscription.Subscription<Msg, PaperServer> =>
  Subscription.direct<
    { readonly toMessage: typeof toMessage; readonly suggest: CommandOptions["suggest"] },
    Msg,
    PaperServer
  >(
    `command ${name}`,
    undefined,
    { toMessage, suggest: options.suggest },
    (context, controls) => {
      const { host, server } = Context.get(context, PaperServer);
      const { permission } = options;
      // Whether `sender` may run the command; the refusal says so to the sender.
      const allowed = (sender: org.bukkit.command.CommandSender) => permission === undefined || registered?.testPermission(sender) !== false;
      const subscription = host.command(
        name,
        options.description ?? "",
        options.usage ?? `/${name}`,
        options.aliases ?? [],
        (sender, args) => {
          if (!allowed(sender)) return;
          controls.enter((latest) => {
            const message = latest.toMessage(sender, Java.from(args));
            if (message !== undefined) controls.emit(message);
          });
        },
        (sender, args) => {
          let suggestions: ReadonlyArray<string> = [];
          if (permission !== undefined && !sender.hasPermission(permission)) return suggestions;
          controls.enter((latest) => {
            suggestions = latest.suggest?.(sender, Java.from(args)) ?? [];
          });
          return suggestions;
        },
      );
      // The command as the server knows it, under the name only this game's has: Paper asks its permission, off the
      // server thread too, to decide who sees and may run it.
      const registered = permission === undefined ? null : server.getCommandMap().getCommand(`${host.getId()}:${name}`);
      if (permission !== undefined) {
        if (registered === null) throw new Error(`/${host.getId()}:${name} is not registered`);
        registered.setPermission(permission);
        for (const player of server.getOnlinePlayers()) player.updateCommands();
      }
      return () => subscription.close();
    },
  );

/**
 * The Paper vocabulary: what a game adds to its host-free logic on a server. Its host marker is
 * `PaperServer`, so mounting one needs the server. Tags for menus, sidebars and boss bars come here.
 */
export interface Elements extends View.Elements {
  readonly Tags: {};
  readonly Host: PaperServer;
}

export const vocabulary: View.Vocabulary<Elements> = { name: "Paper", tags: {} };

/** The vocabulary's `Component.withElements`, which mounting a Paper component goes through. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- its signature is effect/ui's `Component.Define`, not ours to give a data-last form
const define: Component.Define<Elements> = Component.withElements(vocabulary);

/**
 * `Html.component` for Paper: finishes a `Component.define(...).logic(...)` with server subscriptions in `make`,
 * `Paper.component(logic).make({ subscriptions: () => [...] })`. A game draws nothing, so `view` is optional.
 */
export const component = Mount.hosted(define);

/**
 * Mounts an Effect UI component as the game, with its message log recorded (see `Recording`).
 * Runs until the revision stops; then the component unmounts and the recording is completed.
 * A game that fails starts over from `init` and the failure is reported (see `Supervisor`).
 */
export const mount: {
  <Props>(props: Props): <Events, R>(game: Component.Mountable<Props, Events, R>) => Effect.Effect<never, never, Mount.Requires<R> | PaperServer>;
  <Props, Events, R>(game: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | PaperServer>;
} = dual(2, <Props, Events, R>(game: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | PaperServer> =>
  Effect.gen(function* () {
    const { host, plugin } = yield* PaperServer;
    return yield* Mount.mount({
      define,
      elements: vocabulary.name,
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
 * released when the revision stops. It has the server's `Connector`, for `Instances.layerSelf`.
 */
export const make = <E>(program: Effect.Effect<unknown, E, PaperServer | Connector | Scope.Scope>): Bundle.Bundle<"paper"> =>
  Bundle.make((host: PaperHost) => Context.make(PaperServer, PaperServer.of({ host, server: host.getServer(), plugin: host.getPlugin() })), program);

export { release, spec } from "./Spec.ts";
