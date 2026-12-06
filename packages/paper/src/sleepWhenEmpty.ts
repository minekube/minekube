/// <reference types="@minekube/paper-types" />
import type { Instances } from "@minekube/network/InstancesClient";
import { Sleep } from "@minekube/runtime";
import { type Duration, Effect } from "effect";
import { on } from "./Paper.ts";
import { PaperServer } from "./PaperServer.ts";

/**
 * Stops this server's managed instance once no player has been on it for `after`; a player's login wakes it again.
 * It counts the players online and those who joined since it last counted, on the server thread, and does nothing on
 * a server that is no managed instance. Run it next to the game, with the instance's API:
 *
 * ```ts
 * export default Paper.make(Effect.gen(function* () {
 *   yield* Effect.forkScoped(sleepWhenEmpty("10 minutes").pipe(Effect.provide(Instances.layerSelf)));
 *   return yield* Paper.mount(Game, {});
 * }));
 * ```
 *
 * It is policy, not platform: to count otherwise (players who are not AFK, say), call `Sleep.whenEmpty` with your own
 * count, or copy both into the project and change them.
 */
export const sleepWhenEmpty = (after: Duration.Input): Effect.Effect<void, never, PaperServer | Instances> =>
  Effect.scoped(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    // A player who joined and left between two counts was on too.
    let joined = 0;
    yield* on("org.bukkit.event.player.PlayerJoinEvent", () => Effect.sync(() => void joined++));
    yield* Sleep.whenEmpty(after, Effect.sync(() => {
      const players = server.getOnlinePlayers().size() + joined;
      joined = 0;
      return players;
    }));
  }));
