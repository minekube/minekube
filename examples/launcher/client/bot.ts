import { Client, MinecraftClient } from "@minekube/client";
import { Effect, Layer, Schedule } from "effect";
import { View } from "effect/ui";
import { BotMessage, ClickSign, FindSign, LauncherBot, WalkTo } from "./LauncherBot.ts";

// The client half: the Bot's Commands call the client's own API, typed from the client jar.
const BlockHitResult = Java.type("net.minecraft.world.phys.BlockHitResult");
const BlockPos = Java.type("net.minecraft.core.BlockPos");
const BlockTags = Java.type("net.minecraft.tags.BlockTags");
const Direction = Java.type("net.minecraft.core.Direction");
const EntityAnchor = Java.type("net.minecraft.commands.arguments.EntityAnchorArgument$Anchor");
const InteractionHand = Java.type("net.minecraft.world.InteractionHand");
const Vec3 = Java.type("net.minecraft.world.phys.Vec3");

const tick = Effect.sleep("50 millis");

const Commands = Layer.mergeAll(
  FindSign.toLayer(Effect.gen(function* () {
    const { minecraft } = yield* MinecraftClient;
    return () =>
      Effect.gen(function* () {
        const { player, level } = yield* Effect.sync(() => ({ player: minecraft.player, level: minecraft.level })).pipe(
          Effect.filterOrFail((world) => world.player !== null && world.level !== null, () => "not in a world yet"),
          Effect.retry(Schedule.spaced("250 millis")), // until the player joins: never fails
          Effect.orDie,
        );
        yield* Effect.sleep("1 second"); // let the server place the sign and send the chunks
        const around = player.blockPosition();
        for (let dx = -8; dx <= 8; dx++) {
          for (let dz = -8; dz <= 8; dz++) {
            for (let dy = -2; dy <= 2; dy++) {
              const pos = new BlockPos(around.getX() + dx, around.getY() + dy, around.getZ() + dz);
              if (level.getBlockState(pos).is(BlockTags.ALL_SIGNS)) {
                return BotMessage.FoundSign({ sign: { x: pos.getX(), y: pos.getY(), z: pos.getZ() } });
              }
            }
          }
        }
        return yield* Effect.die(new Error("no sign within 8 blocks"));
      });
  })),
  WalkTo.toLayer(Effect.gen(function* () {
    const { minecraft } = yield* MinecraftClient;
    return ({ sign }) =>
      Effect.gen(function* () {
        const player = minecraft.player;
        const target = Vec3.atCenterOf(new BlockPos(sign.x, sign.y, sign.z));
        while (player.position().distanceTo(target) > 3) {
          player.lookAt(EntityAnchor.EYES, target);
          minecraft.options.keyUp.setDown(true);
          yield* tick;
        }
        minecraft.options.keyUp.setDown(false);
        player.lookAt(EntityAnchor.EYES, target);
        return BotMessage.Arrived();
      });
  })),
  ClickSign.toLayer(Effect.gen(function* () {
    const { minecraft } = yield* MinecraftClient;
    return ({ sign }) =>
      Effect.gen(function* () {
        const player = minecraft.player;
        const pos = new BlockPos(sign.x, sign.y, sign.z);
        yield* tick;
        const start = player.getY();
        minecraft.gameMode.useItemOn(player, InteractionHand.MAIN_HAND, new BlockHitResult(Vec3.atCenterOf(pos), Direction.UP, pos, false));
        let top = start;
        for (let i = 0; i < 40; i++) {
          yield* tick;
          top = Math.max(top, player.getY());
        }
        return BotMessage.Launched({ rise: Math.round((top - start) * 10) / 10 });
      });
  })),
);

const Player = Client.component(LauncherBot).make({ view: () => View.text("") });

export default Client.make(Client.mount(Player, {}).pipe(Effect.provide(Commands)));
