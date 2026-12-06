import { Client, make } from "@minekube/client";
import { Effect } from "effect";

// Types `/browse home` in chat once, as a player does: the server's command opens the wall's page again.
export default make(Effect.gen(function* () {
  const { minecraft } = yield* Client;
  yield* Effect.sync(() => minecraft.getConnection()?.sendCommand("browse home"));
}));
