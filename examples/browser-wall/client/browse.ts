import { Client, MinecraftClient } from "@minekube/client";
import { Effect } from "effect";

// Types `/browse home` in chat once, as a player does: the server's command opens the wall's page again.
export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  yield* Effect.sync(() => minecraft.getConnection()?.sendCommand("browse home"));
}));
