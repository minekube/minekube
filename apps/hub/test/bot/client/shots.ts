import { Client, MinecraftClient } from "@minekube/client";
import { Effect, Schedule } from "effect";
import { spawn } from "../../../src/World.ts";

// The bot of screenshots.ts: in the hub, it sees as far as a player does (render distance 16, field of view 70), takes
// the arrival, the login key, and the board from the end of the nave, then clicks the key and takes the login dialog
// once its code is in. Then it says it is done.
const DialogScreen = Java.type("net.minecraft.client.gui.screens.dialog.DialogScreen");
const EntityHitResult = Java.type("net.minecraft.world.phys.EntityHitResult");
const InteractionHand = Java.type("net.minecraft.world.InteractionHand");
const Screenshot = Java.type("net.minecraft.client.Screenshot");

/** Where each picture is taken from: the feet, and the yaw and pitch of the eyes. */
/** The board's flaps turn when the bot arrives: the arrival is taken last, the board at rest. */
const views = [
  { name: "key", at: [spawn.x, spawn.y, spawn.z], yaw: 148, pitch: 8 },
  { name: "board", at: [0.5, spawn.y, -70.5], yaw: 180, pitch: -22 },
  { name: "arrival", at: [spawn.x, spawn.y, spawn.z], yaw: 180, pitch: -8 },
] as const;

export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  const onRender = <A>(f: () => A) => Effect.callback<A>((resume) => minecraft.execute(() => resume(Effect.succeed(f()))));
  const shoot = (name: string) =>
    Effect.callback<void>((resume) => {
      Screenshot.grab(minecraft.gameDirectory, `hub-${name}.png`, minecraft.gameRenderer.mainRenderTarget(), 1, () => resume(Effect.void));
    }).pipe(Effect.andThen(Effect.log(`hub-shot ${name}`)));
  // The key's interaction, once the hub has shown it: the world is there.
  const key = yield* onRender(() => {
    const level = minecraft.level;
    if (level === null || minecraft.player === null || minecraft.gui.screen() !== null) return undefined;
    for (const entity of level.entitiesForRendering()) if (entity.getType().toString() === "entity.minecraft.interaction") return entity;
    return undefined;
  }).pipe(
    Effect.filterOrFail((entity) => entity !== undefined, () => "no key yet"),
    Effect.retry(Schedule.spaced("250 millis")),
    Effect.orDie,
  );
  yield* onRender(() => {
    minecraft.options.renderDistance().set(16);
    minecraft.options.fov().set(70);
    minecraft.options.broadcastOptions();
  });
  yield* Effect.sleep("10 seconds");
  for (const view of views) {
    yield* onRender(() => minecraft.player?.absSnapTo(view.at[0], view.at[1], view.at[2], view.yaw, view.pitch));
    yield* Effect.sleep("5 seconds");
    yield* shoot(view.name);
  }
  // Two blocks short of the key, in reach, as hub.e2e's bot steps: a click, and the dialog with the code.
  yield* onRender(() => minecraft.player?.absSnapTo(key.getX(), spawn.y, key.getZ() + 2, 180, 10));
  yield* Effect.sleep("2 seconds");
  yield* onRender(() => {
    const player = minecraft.player;
    if (player !== null) minecraft.gameMode?.interact(player, key, new EntityHitResult(key), InteractionHand.MAIN_HAND);
  });
  yield* onRender(() => minecraft.gui.screen() instanceof DialogScreen).pipe(
    Effect.filterOrFail((open) => open, () => "no dialog yet"),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 80 }),
    Effect.ignore,
  );
  yield* Effect.sleep("3 seconds");
  yield* shoot("dialog");
  yield* Effect.log("hub-shot done");
}));
