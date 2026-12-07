import { Client, MinecraftClient } from "@minekube/client";
import { Effect, Schedule } from "effect";
import { cameras } from "../cameras.ts";

// The bot of screenshots.ts: in the hall, it stands at each camera of the preview, waits for the chunks to draw, and
// takes a screenshot named after it, then says it is done.
const BlockPos = Java.type("net.minecraft.core.BlockPos");
const Screenshot = Java.type("net.minecraft.client.Screenshot");

export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  const onRender = <A>(f: () => A) => Effect.callback<A>((resume) => minecraft.execute(() => resume(Effect.succeed(f()))));
  yield* onRender(() => minecraft.player !== null && minecraft.gui.screen() === null && minecraft.level?.getBlockState(new BlockPos(8, 64, 0)).toString() !== "Block{minecraft:air}").pipe(
    Effect.filterOrFail((ready) => ready, () => "not in the hall yet"),
    Effect.retry(Schedule.spaced("250 millis")),
    Effect.orDie,
  );
  for (const camera of cameras) {
    yield* onRender(() => minecraft.player?.absSnapTo(camera.eye[0], camera.eye[1] - 1.62, camera.eye[2], camera.yaw, camera.pitch));
    yield* Effect.sleep("5 seconds");
    yield* Effect.callback<void>((resume) => {
      Screenshot.grab(minecraft.gameDirectory, `hall-${camera.name}.png`, minecraft.gameRenderer.mainRenderTarget(), 1, () => resume(Effect.void));
    });
    yield* Effect.log(`hall-shot ${camera.name}`);
  }
  yield* Effect.log("hall-shot done");
}));
