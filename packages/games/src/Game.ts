/// <reference types="@minekube/paper" />
import { Cause, Context, Effect, Exit, Scope } from "effect";
import { currentHost, type EventPriority, type GameHost } from "./host.ts";


/** The server a game runs on, with the full Paper API typed from the installed jars. */
export class Paper extends Context.Service<Paper, {
  readonly server: org.bukkit.Server;
  readonly plugin: org.bukkit.plugin.Plugin;
  readonly host: GameHost;
}>()("@minekube/games/Paper") {}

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

/** A game bundle's entry, as the runtime calls it. */
export interface Game {
  start(): void;
  stop(): string | undefined;
}

/**
 * Defines a game from an Effect program. The program runs once per revision; everything it
 * acquires in its Scope (listeners, fibers, commands) is released when the revision stops.
 */
export const make = <E>(program: Effect.Effect<void, E, Paper | Scope.Scope>): Game => {
  let scope: Scope.Closeable | undefined;
  return {
    start() {
      const host = currentHost();
      const open = Effect.runSync(Scope.make());
      scope = open;
      Effect.runFork(program.pipe(
        Scope.provide(open),
        Effect.provideService(Paper, Paper.of({ host, server: host.getServer(), plugin: host.getPlugin() })),
        Effect.catchCause((cause) => Effect.sync(() => host.report(Cause.pretty(cause)))),
      ));
    },
    stop() {
      if (scope !== undefined) Effect.runSync(Scope.close(scope, Exit.void));
      scope = undefined;
      return undefined;
    },
  };
};
