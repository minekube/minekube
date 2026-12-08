import { Client, MinecraftClient } from "@minekube/client";
import { Clock, Effect, Schedule } from "effect";

// The bot of world.e2e.ts: once the world view's blocks are in its world, it notes the lamp, clicks the gold block as a
// player would, and notes the lamp again once it changed, with the time, so the test tells this run from an older log.
const BlockHitResult = Java.type("net.minecraft.world.phys.BlockHitResult");
const BlockPos = Java.type("net.minecraft.core.BlockPos");
const Direction = Java.type("net.minecraft.core.Direction");
const InteractionHand = Java.type("net.minecraft.world.InteractionHand");
const Vec3 = Java.type("net.minecraft.world.phys.Vec3");

export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  /** Runs `f` on the render thread, where the client's world may be touched. */
  const onRender = <A>(f: () => A) => Effect.callback<A>((resume) => minecraft.execute(() => resume(Effect.succeed(f()))));
  const stateAt = (x: number, y: number, z: number) => onRender(() => minecraft.level?.getBlockState(new BlockPos(x, y, z)).toString() ?? "none");
  // In the world, past the screens of joining, the gold block there.
  yield* onRender(() => minecraft.player !== null && minecraft.gui.screen() === null && minecraft.level?.getBlockState(new BlockPos(0, 65, -3)).toString() === "Block{minecraft:gold_block}").pipe(
    Effect.filterOrFail((ready) => ready, () => "not in the world yet"),
    Effect.retry(Schedule.spaced("250 millis")),
    Effect.orDie,
  );
  const before = yield* stateAt(0, 67, -6);
  yield* Effect.log(`world-e2e at ${yield* Clock.currentTimeMillis} before ${before}`);
  yield* onRender(() => {
    const player = minecraft.player;
    if (player === null) return;
    player.setPos(0.5, 65, -0.5);
    minecraft.gameMode?.useItemOn(player, InteractionHand.MAIN_HAND, new BlockHitResult(new Vec3(0.5, 65.5, -2.0), Direction.SOUTH, new BlockPos(0, 65, -3), false));
  });
  const after = yield* stateAt(0, 67, -6).pipe(
    Effect.filterOrFail((state) => state !== before, () => "not changed yet"),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 }),
    Effect.orElseSucceed(() => "unchanged"),
  );
  yield* Effect.log(`world-e2e at ${yield* Clock.currentTimeMillis} after ${after}`);
}));
