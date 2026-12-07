import { Client, MinecraftClient } from "@minekube/client";
import { Clock, Effect, Schedule } from "effect";

// The bot of hub.e2e.ts: once in the hub, it steps up to the floating key and clicks its interaction, as a player
// would, then says which screen opened, by its title: the login dialog, if the click reached the hub's view and its answer came back.
const DialogScreen = Java.type("net.minecraft.client.gui.screens.dialog.DialogScreen");
const EntityHitResult = Java.type("net.minecraft.world.phys.EntityHitResult");
const InteractionHand = Java.type("net.minecraft.world.InteractionHand");

export default Client.make(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  /** Runs `f` on the render thread, where the client's world may be touched. */
  const onRender = <A>(f: () => A) => Effect.callback<A>((resume) => minecraft.execute(() => resume(Effect.succeed(f()))));
  // The key's interaction, once the hub has shown it.
  const key = yield* onRender(() => {
    const level = minecraft.level;
    // In the world, past the screens of joining.
    if (level === null || minecraft.player === null || minecraft.gui.screen() !== null) return undefined;
    for (const entity of level.entitiesForRendering()) if (entity.getType().toString() === "entity.minecraft.interaction") return entity;
    return undefined;
  }).pipe(
    Effect.filterOrFail((entity) => entity !== undefined, () => "no key yet"),
    Effect.retry(Schedule.spaced("250 millis")),
    Effect.orDie,
  );
  yield* Effect.log(`hub-e2e sees the key at ${key.getX()} ${key.getY()} ${key.getZ()}`);
  // In reach, two blocks short of it; the hub lets the step stand once the client has sent it.
  yield* onRender(() => minecraft.player?.setPos(key.getX(), minecraft.player.getY(), key.getZ() + 2));
  yield* Effect.sleep("500 millis");
  yield* onRender(() => {
    const player = minecraft.player;
    if (player !== null) minecraft.gameMode?.interact(player, key, new EntityHitResult(key), InteractionHand.MAIN_HAND);
  });
  const screen = yield* onRender(() => {
    const open = minecraft.gui.screen();
    return open instanceof DialogScreen ? `dialog: ${open.getTitle().getString()}` : undefined;
  }).pipe(
    Effect.filterOrFail((name) => name !== undefined, () => "no dialog yet"),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 80 }),
    Effect.orElseSucceed(() => "none"),
  );
  // With the time, so the test tells this run from a log an earlier one left.
  yield* Effect.log(`hub-e2e at ${yield* Clock.currentTimeMillis} screen ${screen}`);
}));
