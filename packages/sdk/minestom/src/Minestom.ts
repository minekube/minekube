/// <reference types="@minekube/minestom-types" />
import type { Connector } from "@minekube/network/Connector";
import { Bundle, Mount } from "@minekube/runtime";
import { Context, Effect, type Scope } from "effect";
import { dual } from "effect/Function";
import { Component, Subscription, type View } from "effect/ui";
import type { MinestomHost } from "./host.ts";
import { MinestomServer } from "./MinestomServer.ts";

/** Any event class a Minestom listener can be added for, by its binary Java name. */
export type EventName = keyof JavaEvents;

type CommandSender = net.minestom.server.command.CommandSender;
type CommandContext = net.minestom.server.command.builder.CommandContext;

/**
 * Handles `event` while the surrounding Scope is open. Minestom waits for the handler, which runs on the runtime's
 * thread, so it can cancel the event or set its results, such as the instance a player spawns in.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the event type comes from the first argument, so a data-last form could not infer the handler's event
export const on = <K extends EventName, E, R>(
  event: K,
  handler: (event: JavaEvents[K]) => Effect.Effect<void, E, R>,
): Effect.Effect<void, never, MinestomServer | Scope.Scope | R> =>
  Effect.gen(function* () {
    const { host } = yield* MinestomServer;
    const context = yield* Effect.context<R>();
    const run = Effect.runSyncWith(context);
    yield* Effect.acquireRelease(
      Effect.sync(() => host.listen(event, (value) => run(handler(value).pipe(Effect.orDie)))),
      (subscription) => Effect.sync(() => subscription.close()),
    );
  });

export interface EventOptions {
  /** Cancels the event (a `CancellableEvent`) whenever it becomes a message, before `update` runs. */
  readonly cancel?: boolean;
  /** Tells two subscriptions to the same event class apart. */
  readonly key?: string;
}

/**
 * A Subscription that turns a Minestom event into a component message. `toMessage` runs on the runtime's thread
 * while Minestom waits, with the latest declaration, so it can read the Model it was declared with; `undefined`
 * ignores the event. The message's `update`, and the Commands it issues up to their first wait, run before Minestom
 * continues.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the event type comes from the first argument, so a data-last form could not infer `toMessage`'s event
export const event = <K extends EventName, Msg>(
  eventClass: K,
  toMessage: (event: JavaEvents[K]) => Msg | undefined,
  options: EventOptions = {},
): Subscription.Subscription<Msg, MinestomServer> =>
  Subscription.direct<(event: JavaEvents[K]) => Msg | undefined, Msg, MinestomServer>(
    eventClass,
    options.key,
    toMessage,
    (context, controls) => {
      const { host } = Context.get(context, MinestomServer);
      // oxlint-disable-next-line minekube/java-type -- this module also loads in bun test, where GraalJS's Java is missing; once per subscription, on the server
      const CancellableEvent = Java.type("net.minestom.server.event.trait.CancellableEvent");
      const subscription = host.listen(eventClass, (event) =>
        controls.enter((latest) => {
          const message = latest(event);
          if (message === undefined) return;
          controls.emit(
            message,
            options.cancel === true
              ? () => {
                if (!(event instanceof CancellableEvent)) throw new Error(`${eventClass} cannot be cancelled`);
                event.setCancelled(true);
              }
              : undefined,
          );
        }));
      return () => subscription.close();
    },
  );

export interface CommandOptions {
  /** More names for the same command. */
  readonly aliases?: ReadonlyArray<string>;
  /** Tells two subscriptions to the same command apart. */
  readonly key?: string;
  /**
   * Who may use the command, Minestom's `CommandCondition` (Minestom has no permissions): a sender for whom it is
   * false does not see the command in their command list, and running it anyway is refused with a message, before
   * `toMessage` runs. Without it, everyone may use the command.
   */
  readonly condition?: (sender: CommandSender) => boolean;
}

/**
 * A Subscription that makes `/name` a command of the server while it runs (a Minestom `Command` with a default
 * executor) and turns each run of it into a component message. `toMessage` gets Minestom's sender and
 * `CommandContext` (`getInput()` is what was typed); `undefined` ignores the run. With a `condition`, only senders it
 * allows see and run the command. Stopping the Subscription, as a new
 * revision does, takes the command away again.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- it makes a Subscription, from a name: there is no value to pipe into it
export const command = <Msg>(
  name: string,
  toMessage: (sender: CommandSender, context: CommandContext) => Msg | undefined,
  options: CommandOptions = {},
): Subscription.Subscription<Msg, MinestomServer> =>
  Subscription.direct<typeof toMessage, Msg, MinestomServer>(`/${name}`, options.key, toMessage, (context, controls) => {
    const { host } = Context.get(context, MinestomServer);
    // oxlint-disable-next-line minekube/java-type -- this module also loads in bun test, where GraalJS's Java is missing; once per subscription, on the server
    const Command = Java.type("net.minestom.server.command.builder.Command");
    const command = new Command(name, ...(options.aliases ?? []));
    const { condition } = options;
    if (condition !== undefined) {
      // Minestom asks with no command string for the command list, and with what was typed when it runs.
      command.setCondition((sender: CommandSender, typed: string | null) => {
        const allowed = condition(sender);
        if (!allowed && typed !== null) sender.sendMessage(`You may not use /${name}.`);
        return allowed;
      });
    }
    command.setDefaultExecutor((sender: CommandSender, run: CommandContext) => {
      if (condition !== undefined && !condition(sender)) return;
      controls.enter((latest) => {
        const message = latest(sender, run);
        if (message !== undefined) controls.emit(message);
      });
    });
    const subscription = host.register(command);
    return () => subscription.close();
  });

/**
 * Registers `command` with Minestom's command manager while the surrounding Scope is open: any `Command` with its
 * syntaxes, conditions and suggestions, which run on the runtime's thread.
 */
export const register = (command: net.minestom.server.command.builder.Command): Effect.Effect<void, never, MinestomServer | Scope.Scope> =>
  Effect.gen(function* () {
    const { host } = yield* MinestomServer;
    yield* Effect.acquireRelease(Effect.sync(() => host.register(command)), (subscription) => Effect.sync(() => subscription.close()));
  });

/** The part of `CompletableFuture` `future` uses: the generated types leave `java.util.concurrent` opaque. */
interface Completable<A> {
  /** `result` is the future's value when `failure` is null. */
  whenComplete(callback: (result: A, failure: java.lang.Throwable | null) => void): unknown;
}

/**
 * Waits for a future Minestom completes on its own threads (`Player.setInstance`, `Instance.loadChunk`, …). Its
 * failure is the Java exception. The runtime runs the future's callback on its own thread, as it does any JS function
 * Minestom calls, so the effect resumes there.
 */
export const future = <A>(value: java.util.concurrent.CompletableFuture<A>): Effect.Effect<A, java.lang.Throwable> =>
  Effect.callback<A, java.lang.Throwable>((resume) => {
    // The generated types leave java.util.concurrent opaque; this is its CompletableFuture.
    const completable = value as unknown as Completable<A>;
    completable.whenComplete((result, failure) => resume(failure === null || failure === undefined ? Effect.succeed(result) : Effect.fail(failure)));
  });

/**
 * The Minestom vocabulary: what a game adds to its host-free logic on a Minestom server. Its host marker is
 * `MinestomServer`, so mounting one needs the server.
 */
export interface Elements extends View.Elements {
  readonly Tags: {};
  readonly Host: MinestomServer;
}

export const vocabulary: View.Vocabulary<Elements> = { name: "Minestom", tags: {} };

/** The vocabulary's `Component.withElements`, which mounting a Minestom component goes through. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- its signature is effect/ui's `Component.Define`, not ours to give a data-last form
const define: Component.Define<Elements> = Component.withElements(vocabulary);

/**
 * `Html.component` for Minestom: finishes a `Component.define(...).logic(...)` with Minestom subscriptions in `make`,
 * `Minestom.component(logic).make({ subscriptions: () => [...] })`. A game draws nothing, so `view` is optional.
 */
export const component = Mount.hosted(define);

/**
 * Mounts an Effect UI component as the game, with its message log recorded to `minekube/recordings/<game>`. Runs
 * until the revision stops; then the component unmounts and the recording is completed. A game that fails starts over
 * from `init` and the failure is reported.
 */
export const mount: {
  <Props>(props: Props): <Events, R>(game: Component.Mountable<Props, Events, R>) => Effect.Effect<never, never, Mount.Requires<R> | MinestomServer>;
  <Props, Events, R>(game: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | MinestomServer>;
} = dual(2, <Props, Events, R>(game: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | MinestomServer> =>
  Effect.gen(function* () {
    const { host } = yield* MinestomServer;
    return yield* Mount.mount({
      define,
      elements: vocabulary.name,
      component: game,
      props,
      host,
      recordings: host.getDataDirectory().resolve("recordings"),
      wireHost: "server",
    });
  }));

/**
 * Defines a game from an Effect program, run once per revision on the runtime's thread. Everything it acquires in its
 * Scope (listeners, commands, instances it registers, fibers, Layers) is released when the revision stops. It has the
 * server's `Connector`, for `Instances.layerSelf`.
 */
export const make = <E>(program: Effect.Effect<unknown, E, MinestomServer | Connector | Scope.Scope>): Bundle.Bundle<"minestom"> =>
  Bundle.make((host: MinestomHost) => Context.make(MinestomServer, MinestomServer.of({ host, process: host.getProcess() })), program);

export { release, spec } from "./Spec.ts";
