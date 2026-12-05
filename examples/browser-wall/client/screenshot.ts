import { Client, make } from "@minekube/client";
import { Effect } from "effect";

// Saves what the player sees as `screenshots/<bundle id>.png` in the client's game directory, for a person to
// look at what the test checked.
const Screenshot = Java.type("net.minecraft.client.Screenshot");

export default make(Effect.gen(function* () {
  const { minecraft, host } = yield* Client;
  yield* Effect.sleep("500 millis"); // a few frames with the latest maps
  yield* Effect.callback<void>((resume) => {
    Screenshot.grab(minecraft.gameDirectory, `${host.getId()}.png`, minecraft.gameRenderer.mainRenderTarget(), 1, () => resume(Effect.void));
  });
}));
