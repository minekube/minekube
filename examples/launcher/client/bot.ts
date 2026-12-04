import { Client, make } from "@minekube/client";
import { Effect, Schedule } from "effect";

// A player for the launcher's end-to-end test, through the client's own API: find the sign, walk up
// to it, right-click it, and report how high the launch carried the player.
const BlockHitResult = Java.type("net.minecraft.world.phys.BlockHitResult");
const BlockPos = Java.type("net.minecraft.core.BlockPos");
const BlockTags = Java.type("net.minecraft.tags.BlockTags");
const Direction = Java.type("net.minecraft.core.Direction");
const EntityAnchor = Java.type("net.minecraft.commands.arguments.EntityAnchorArgument$Anchor");
const InteractionHand = Java.type("net.minecraft.world.InteractionHand");
const Vec3 = Java.type("net.minecraft.world.phys.Vec3");

const tick = Effect.sleep("50 millis");

export default make(Effect.gen(function* () {
  const { minecraft, host } = yield* Client;
  const inWorld = Effect.sync(() => minecraft.player && minecraft.level ? { player: minecraft.player, level: minecraft.level } : undefined).pipe(
    Effect.filterOrFail((world) => world !== undefined, () => "not in a world yet"),
    Effect.retry(Schedule.spaced("250 millis")),
  );
  const { player, level } = yield* inWorld;
  yield* Effect.sleep("1 second"); // let the server place the sign and send the chunks

  const around = player.blockPosition();
  let sign: net.minecraft.core.BlockPos | undefined;
  for (let dx = -8; dx <= 8 && sign === undefined; dx++) {
    for (let dz = -8; dz <= 8 && sign === undefined; dz++) {
      for (let dy = -2; dy <= 2 && sign === undefined; dy++) {
        const pos = new BlockPos(around.getX() + dx, around.getY() + dy, around.getZ() + dz);
        if (level.getBlockState(pos).is(BlockTags.ALL_SIGNS)) sign = pos;
      }
    }
  }
  if (sign === undefined) return yield* Effect.fail("no sign within 8 blocks");
  const target = Vec3.atCenterOf(sign);
  host.log(`sign at ${sign.toShortString()}`);

  // Walk up to it like a player: face it and hold the forward key.
  while (player.position().distanceTo(target) > 3) {
    player.lookAt(EntityAnchor.EYES, target);
    minecraft.options.keyUp.setDown(true);
    yield* tick;
  }
  minecraft.options.keyUp.setDown(false);
  player.lookAt(EntityAnchor.EYES, target);
  yield* tick;

  const start = player.getY();
  minecraft.gameMode!.useItemOn(player, InteractionHand.MAIN_HAND, new BlockHitResult(target, Direction.UP, sign, false));
  let top = start;
  for (let i = 0; i < 40; i++) {
    yield* tick;
    top = Math.max(top, player.getY());
  }
  host.log(`rise=${(top - start).toFixed(1)}`);
}));
