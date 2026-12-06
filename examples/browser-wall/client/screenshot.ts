import { Client, MinecraftClient } from "@minekube/client";
import { Effect } from "effect";
import { View } from "effect/ui";
import { Grab, Screenshot, ScreenshotMessage } from "./WallViewer.ts";

// Saves what the player sees as `screenshots/<bundle id>.png` in the client's game directory, for a person to
// look at what the test checked.
const ScreenshotApi = Java.type("net.minecraft.client.Screenshot");

/** Runs once the client went once round its loop, which draws a frame: tasks run at the start of each round. */
export const nextFrame = (minecraft: net.minecraft.client.Minecraft) =>
  Effect.callback<void>((resume) => {
    minecraft.execute(() => minecraft.execute(() => resume(Effect.void)));
  });

const Commands = Grab.toLayer(Effect.gen(function* () {
  const { minecraft, host } = yield* MinecraftClient;
  return () =>
    nextFrame(minecraft).pipe(
      // The frame drawn with the maps the viewer reported, not one from before they arrived.
      Effect.andThen(Effect.callback<void>((resume) => {
        ScreenshotApi.grab(minecraft.gameDirectory, `${host.getId()}.png`, minecraft.gameRenderer.mainRenderTarget(), 1, () => resume(Effect.void));
      })),
      Effect.as(ScreenshotMessage.Saved()),
    );
}));

const Shot = Client.component(Screenshot).make({ view: () => View.text("") });

export default Client.make(Client.mount(Shot, {}).pipe(Effect.provide(Commands)));
