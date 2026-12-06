/// <reference types="@minekube/minestom-types" />
import type { Instances } from "@minekube/network/InstancesClient";
import { Sleep } from "@minekube/runtime";
import { type Duration, Effect } from "effect";
import { on } from "./Minestom.ts";
import { MinestomServer } from "./MinestomServer.ts";

/**
 * Stops this server's managed instance once no player has been on it for `after`; a player's login wakes it again.
 * It counts the players online, those still configuring, and those who arrived since it last counted, on the runtime's
 * thread, and does nothing on a server that is no managed instance. Run it next to the game, with the instance's API:
 *
 * ```ts
 * export default Minestom.make(Effect.gen(function* () {
 *   yield* Effect.forkScoped(sleepWhenEmpty("10 minutes").pipe(Effect.provide(Instances.layerSelf)));
 *   return yield* Minestom.mount(Game, {});
 * }));
 * ```
 *
 * It is policy, not platform: to count otherwise (players who are not AFK, say), call `Sleep.whenEmpty` with your own
 * count, or copy both into the project and change them.
 */
export const sleepWhenEmpty = (after: Duration.Input): Effect.Effect<void, never, MinestomServer | Instances> =>
  Effect.scoped(Effect.gen(function* () {
    const connections = (yield* MinestomServer).process.connection();
    // A player who arrived and left between two counts was on too.
    let arrived = 0;
    yield* on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", () => Effect.sync(() => void arrived++));
    yield* Sleep.whenEmpty(after, Effect.sync(() => {
      const players = connections.getOnlinePlayerCount() + connections.getConfigPlayers().size() + arrived;
      arrived = 0;
      return players;
    }));
  }));
