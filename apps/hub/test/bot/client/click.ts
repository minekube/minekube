import { Client, MinecraftClient } from "@minekube/client";
import { Clock, Effect, Schedule } from "effect";

// The bot of hub.e2e.ts: once in the hub, it steps up to the floating key and clicks its interaction, as a player
// would, then says which screen opened, by its title: the login dialog, if the click reached the hub's view and its
// answer came back. Then it presses the dialog's "New code" and says which screen is open once the new code is in:
// the login dialog again, shown anew while the code comes and once it is there, without the client falling over.
const DialogScreen = Java.type("net.minecraft.client.gui.screens.dialog.DialogScreen");
const EntityHitResult = Java.type("net.minecraft.world.phys.EntityHitResult");
const InteractionHand = Java.type("net.minecraft.world.InteractionHand");
const AbstractButton = Java.type("net.minecraft.client.gui.components.AbstractButton");
const ContainerEventHandler = Java.type("net.minecraft.client.gui.components.events.ContainerEventHandler");
const KeyEvent = Java.type("net.minecraft.client.input.KeyEvent");
/** Enter, as the key that presses a focused button. */
const enter = 257;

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
  // Presses the open dialog's button labelled `label`, as Enter on it would; whether there was one. The dialog keeps
  // its buttons in a scrolling container.
  const find = (listeners: Iterable<unknown>, label: string): net.minecraft.client.gui.components.AbstractButton | undefined => {
    for (const listener of listeners) {
      if (listener instanceof AbstractButton && listener.getMessage().getString() === label) return listener;
      if (listener instanceof ContainerEventHandler) {
        const inner = find(listener.children(), label);
        if (inner !== undefined) return inner;
      }
    }
    return undefined;
  };
  const press = (label: string) =>
    onRender(() => {
      const open = minecraft.gui.screen();
      const button = open instanceof DialogScreen ? find(open.children(), label) : undefined;
      button?.onPress(new KeyEvent(enter, 0, 0));
      return button !== undefined;
    });
  // The dialog opens while the code comes; "New code" is there once it came.
  const pressed = screen === "none" ? false : yield* press("New code").pipe(
    Effect.filterOrFail((done) => done, () => "no New code yet"),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 40 }),
    Effect.orElseSucceed(() => false),
  );
  // The dialog while the new code comes, then with it: the hub shows it again on each change.
  yield* Effect.sleep("3 seconds");
  const after = yield* onRender(() => {
    const open = minecraft.gui.screen();
    if (minecraft.level === null) return "disconnected";
    return open instanceof DialogScreen ? `dialog: ${open.getTitle().getString()}` : "none";
  });
  // With the time, so the test tells this run from a log an earlier one left.
  yield* Effect.log(`hub-e2e at ${yield* Clock.currentTimeMillis} screen ${screen} new code ${pressed ? after : "not pressed"}`);
}));
