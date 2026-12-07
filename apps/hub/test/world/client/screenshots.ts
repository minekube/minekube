import { Client, MinecraftClient } from "@minekube/client";
import { Effect, Schedule } from "effect";
import { ground } from "../../../src/Hall.ts";
import { cameras } from "../cameras.ts";

// The bot of screenshots.ts: in the hall, it sees as far as a player does (HALL.md: render distance 16, field of view
// 70), stands at each camera of the preview, waits for the chunks to draw, and takes a screenshot named after it, then
// says it is done.
const BlockPos = Java.type("net.minecraft.core.BlockPos");
const Screenshot = Java.type("net.minecraft.client.Screenshot");

export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  const onRender = <A>(f: () => A) => Effect.callback<A>((resume) => minecraft.execute(() => resume(Effect.succeed(f()))));
  yield* onRender(() => minecraft.player !== null && minecraft.gui.screen() === null && minecraft.level?.getBlockState(new BlockPos(8, ground - 1, 0)).toString() !== "Block{minecraft:air}").pipe(
    Effect.filterOrFail((ready) => ready, () => "not in the hall yet"),
    Effect.retry(Schedule.spaced("250 millis")),
    Effect.orDie,
  );
  // The server sends as many chunks as the client says it sees, so it says so before the first camera.
  yield* onRender(() => {
    minecraft.options.renderDistance().set(16);
    minecraft.options.fov().set(70);
    minecraft.options.broadcastOptions();
  });
  yield* Effect.sleep("10 seconds");
  for (const camera of cameras) {
    // Flying, as creative allows, so a camera above the floor stays where it is.
    yield* onRender(() => {
      const player = minecraft.player;
      if (player === null) return;
      player.getAbilities().flying = true;
      player.absSnapTo(camera.eye[0], camera.eye[1] - 1.62, camera.eye[2], camera.yaw, camera.pitch);
    });
    yield* Effect.sleep("5 seconds");
    yield* Effect.callback<void>((resume) => {
      Screenshot.grab(minecraft.gameDirectory, `hall-${camera.name}.png`, minecraft.gameRenderer.mainRenderTarget(), 1, () => resume(Effect.void));
    });
    yield* Effect.log(`hall-shot ${camera.name}`);
  }
  yield* Effect.log("hall-shot done");
}));
