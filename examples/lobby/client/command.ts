import { Client, MinecraftClient } from "@minekube/client";
import { Effect, Schedule } from "effect";

/**
 * A client bundle that types `/<command>` once the player is in a world, as a player would. The
 * end-to-end test installs one per step; each new revision runs its command once.
 */
export const run = (command: string) =>
  Client.make(Effect.gen(function* () {
    const { minecraft } = yield* MinecraftClient;
    const connection = yield* Effect.sync(() => minecraft.player?.connection ?? null).pipe(
      Effect.filterOrFail((connection) => connection !== null, () => "not in a world yet"),
      Effect.retry(Schedule.spaced("250 millis")), // until the player is in a world: never fails
      Effect.orDie,
    );
    yield* Effect.sync(() => connection.sendCommand(command));
  }));
