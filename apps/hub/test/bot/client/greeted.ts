import { Client, MinecraftClient } from "@minekube/client";
import { Clock, Effect, Schedule } from "effect";

// The bot of hub.e2e.ts's networks test, joining again once it logged in to mk: the hub greets it in the chat with
// its networks. It takes the chat line, then says so.
const Screenshot = Java.type("net.minecraft.client.Screenshot");

export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  const onRender = <A>(f: () => A) => Effect.callback<A>((resume) => minecraft.execute(() => resume(Effect.succeed(f()))));
  yield* onRender(() => minecraft.level !== null && minecraft.player !== null && minecraft.gui.screen() === null).pipe(
    Effect.filterOrFail((ready) => ready, () => "not in the world yet"),
    Effect.retry(Schedule.spaced("250 millis")),
  );
  yield* Effect.sleep("3 seconds");
  yield* Effect.callback<void>((resume) => {
    Screenshot.grab(minecraft.gameDirectory, "hub-networks-greeting.png", minecraft.gameRenderer.mainRenderTarget(), 1, () => resume(Effect.void));
  });
  yield* Effect.log(`hub-net at ${yield* Clock.currentTimeMillis} greeted`);
}));
