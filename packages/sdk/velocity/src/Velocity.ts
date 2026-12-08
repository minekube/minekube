/// <reference types="@minekube/velocity-types" />
import { Bundle, Mount } from "@minekube/runtime";
import { Context, Effect, type Scope } from "effect";
import { Component, Subscription, type View } from "effect/ui";
import type { PostOrder, VelocityHost } from "./host.ts";
import { VelocityServer } from "./VelocityServer.ts";

/** Any event class of Velocity's API, by its binary Java name. */
export type EventName = keyof JavaEvents;

/** What `setResult` takes on a `ResultedEvent`, such as `KickedFromServerEvent.ServerKickResult`. */
export type ResultOf<E> = E extends { setResult(result: infer R): void } ? R : never;

type Source = com.velocitypowered.api.command.CommandSource;
type CommandContext = com.mojang.brigadier.context.CommandContext<Source>;

export interface ListenOptions {
  /** Where the handler runs among the others for the event; `NORMAL` by default. */
  readonly order?: PostOrder;
}

/**
 * Handles `event` while the surrounding Scope is open. The handler runs on the runtime's thread while
 * Velocity waits for it, so it can change the event's result.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an SDK constructor from an event name and a handler, as @minekube/paper has it; no subject to pipe.
export const on = <K extends EventName, E, R>(
  event: K,
  handler: (event: JavaEvents[K]) => Effect.Effect<void, E, R>,
  options: ListenOptions = {},
): Effect.Effect<void, never, VelocityServer | Scope.Scope | R> =>
  Effect.gen(function* () {
    const { host } = yield* VelocityServer;
    const context = yield* Effect.context<R>();
    const run = Effect.runSyncWith(context);
    yield* Effect.acquireRelease(
      Effect.sync(() => host.listen(event, options.order ?? "NORMAL", (value) => run(handler(value).pipe(Effect.orDie)))),
      (subscription) => Effect.sync(() => subscription.close()),
    );
  });

export interface EventOptions<E> extends ListenOptions {
  /**
   * The result the event gets whenever it becomes a message, before `update` runs, while Velocity waits:
   * where a kicked player goes, whether a login is allowed. Velocity's analog of `cancel` on Paper events.
   */
  readonly result?: (event: E, server: typeof VelocityServer.Service) => ResultOf<E>;
  /** Tells two subscriptions to the same event class apart. */
  readonly key?: string;
}

/**
 * A Subscription that turns a Velocity event into a component message. `toMessage` runs on the
 * runtime's thread while Velocity waits, with the latest declaration, so it can read the Model it was
 * declared with; `undefined` ignores the event. The message's `update`, and the Commands it issues up
 * to their first wait, run before Velocity continues.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an SDK constructor from an event class and its message, as @minekube/paper has it; no subject to pipe.
export const event = <K extends EventName, Msg>(
  eventClass: K,
  toMessage: (event: JavaEvents[K]) => Msg | undefined,
  options: EventOptions<JavaEvents[K]> = {},
): Subscription.Subscription<Msg, VelocityServer> =>
  Subscription.direct<{ readonly toMessage: typeof toMessage; readonly result: EventOptions<JavaEvents[K]>["result"] }, Msg, VelocityServer>(
    eventClass,
    options.key,
    { toMessage, result: options.result },
    (context, controls) => {
      const server = Context.get(context, VelocityServer);
      // oxlint-disable-next-line minekube/java-type -- this module also loads in bun test, where GraalJS's Java is missing; once per subscription, on the server
      const ResultedEvent = Java.type("com.velocitypowered.api.event.ResultedEvent");
      const subscription = server.host.listen(eventClass, options.order ?? "NORMAL", (event) =>
        controls.enter((latest) => {
          const message = latest.toMessage(event);
          if (message === undefined) return;
          const result = latest.result;
          controls.emit(
            message,
            result === undefined ? undefined : () => {
              if (!(event instanceof ResultedEvent)) throw new Error(`${eventClass} has no result`);
              const resulted: com.velocitypowered.api.event.ResultedEvent = event;
              resulted.setResult(result(event, server));
            },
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
}

/**
 * A Subscription that registers the proxy command `/<name>` (a Brigadier literal, through Velocity's
 * `CommandManager`) and turns each run of it into a component message. `toMessage` gets Brigadier's
 * `CommandContext`, whose `getSource()` is the player or the console; `undefined` ignores the run. The
 * command exists while the subscription does and is gone when the revision stops.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an SDK constructor from a command name and its message, as @minekube/paper has it; no subject to pipe.
export const command = <Msg>(
  name: string,
  toMessage: (context: CommandContext) => Msg | undefined,
  options: CommandOptions = {},
): Subscription.Subscription<Msg, VelocityServer> =>
  Subscription.direct<typeof toMessage, Msg, VelocityServer>(`/${name}`, options.key, toMessage, (context, controls) => {
    const { host, proxy, plugin } = Context.get(context, VelocityServer);
    // oxlint-disable-next-line minekube/java-type -- this module also loads in bun test, where GraalJS's Java is missing; once per subscription, on the server
    const BrigadierCommand = Java.type("com.velocitypowered.api.command.BrigadierCommand");
    const node = BrigadierCommand.literalArgumentBuilder(name)
      .executes((run: CommandContext) => {
        controls.enter((latest) => {
          const message = latest(run);
          if (message !== undefined) controls.emit(message);
        });
        return 1;
      })
      .build();
    const meta = proxy.getCommandManager().metaBuilder(name).aliases(...(options.aliases ?? [])).plugin(plugin).build();
    const subscription = host.register(meta, new BrigadierCommand(node));
    return () => subscription.close();
  });

/**
 * Registers `command` under `meta` while the surrounding Scope is open: any kind Velocity has
 * (`BrigadierCommand`, `SimpleCommand`, `RawCommand`), with its callbacks on the runtime's thread.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- registers Velocity's command and its meta, a pair of Java objects; no subject to pipe.
export const register = (
  meta: com.velocitypowered.api.command.CommandMeta,
  command: com.velocitypowered.api.command.Command,
): Effect.Effect<void, never, VelocityServer | Scope.Scope> =>
  Effect.gen(function* () {
    const { host } = yield* VelocityServer;
    yield* Effect.acquireRelease(Effect.sync(() => host.register(meta, command)), (subscription) => Effect.sync(() => subscription.close()));
  });

/** Registers a plugin message channel while the surrounding Scope is open; `PluginMessageEvent` delivers its messages. */
export const channel = (
  identifier: com.velocitypowered.api.proxy.messages.ChannelIdentifier,
): Effect.Effect<void, never, VelocityServer | Scope.Scope> =>
  Effect.gen(function* () {
    const { host } = yield* VelocityServer;
    yield* Effect.acquireRelease(Effect.sync(() => host.channel(identifier)), (subscription) => Effect.sync(() => subscription.close()));
  });

/** The part of `CompletableFuture` `future` uses: the generated types leave `java.util.concurrent` opaque. */
interface Completable<A> {
  /** `result` is the future's value when `failure` is null. */
  whenComplete(callback: (result: A, failure: java.lang.Throwable | null) => void): unknown;
}

/**
 * Waits for a future Velocity completes on its own threads (`ConnectionRequestBuilder.connect()`,
 * `EventManager.fire`, …). Its failure is the Java exception. The runtime runs the future's callback on
 * its own thread, as it does any JS function Velocity calls, so the effect resumes there.
 */
export const future = <A>(value: java.util.concurrent.CompletableFuture<A>): Effect.Effect<A, java.lang.Throwable> =>
  Effect.callback<A, java.lang.Throwable>((resume) => {
    // The generated types leave java.util.concurrent opaque; this is its CompletableFuture.
    const completable = value as unknown as Completable<A>;
    completable.whenComplete((result, failure) => resume(failure === null || failure === undefined ? Effect.succeed(result) : Effect.fail(failure)));
  });

/**
 * The Velocity vocabulary: what a bundle adds to its host-free logic on a proxy. Its host marker is
 * `VelocityServer`, so mounting one needs the proxy.
 */
export interface Elements extends View.Elements {
  readonly Tags: {};
  readonly Host: VelocityServer;
}

export const vocabulary: View.Vocabulary<Elements> = { name: "Velocity", tags: {} };

/** The vocabulary's `Component.withElements`, which mounting a Velocity component goes through. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- its signature is effect/ui's `Component.Define`, not ours to give a data-last form
const define: Component.Define<Elements> = Component.withElements(vocabulary);

/**
 * `Html.component` for Velocity: finishes a `Component.define(...).logic(...)` with Velocity subscriptions in `make`,
 * `Velocity.component(logic).make({ subscriptions: () => [...] })`. Nothing is drawn, so `view` is optional.
 */
export const component = Mount.hosted(define);

/**
 * Mounts an Effect UI component as the proxy bundle, with its message log recorded to
 * `plugins/minekube/recordings/<bundle>`. Runs until the revision stops. A bundle that fails
 * starts over from `init` and the failure is reported, as games do.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- mounts an effect/ui component with its props, as @minekube/paper's mount does; the bundle's entry.
export const mount = <Props, Events, R>(
  root: Component.Mountable<Props, Events, R>,
  props: Props,
): Effect.Effect<never, never, Mount.Requires<R> | VelocityServer> =>
  Effect.gen(function* () {
    const { host } = yield* VelocityServer;
    return yield* Mount.mount({
      define,
      elements: vocabulary.name,
      component: root,
      props,
      host,
      recordings: host.getDataDirectory().resolve("recordings"),
      wireHost: "server",
    });
  });

/**
 * Defines a proxy bundle from an Effect program, run once per revision on the runtime's thread.
 * Everything it acquires in its Scope (listeners, commands, channels, fibers, Layers) is released when
 * the revision stops.
 */
export const make = <E>(program: Effect.Effect<unknown, E, VelocityServer | Scope.Scope>): Bundle.Bundle<"velocity"> =>
  Bundle.make((host: VelocityHost) => Context.make(VelocityServer, VelocityServer.of({ host, proxy: host.getProxy(), plugin: host.getPlugin() })), program);
