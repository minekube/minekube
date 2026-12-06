import { Client, MinecraftClient } from "@minekube/client";
import { Effect } from "effect";
import { View } from "effect/ui";
import type { Pixel } from "../src/BrowserWall.ts";
import { wall } from "./viewer.ts";
import * as Wall from "./wall.ts";
import { Act, ActionMessage, WallAction } from "./WallViewer.ts";

// An action's client half: aim like a player turning their head, then press the attack key or move the hotbar.
const KeyMapping = Java.type("net.minecraft.client.KeyMapping");
const RotationPacket = Java.type("net.minecraft.network.protocol.game.ServerboundMovePlayerPacket$Rot");

/** How long a player holds still between aiming and clicking: a few server ticks. */
const aimPause = "250 millis";

const Commands = Act.toLayer(Effect.gen(function* () {
  const { minecraft } = yield* MinecraftClient;
  return ({ action, at }) =>
    Effect.gen(function* () {
      const seen = yield* wall(minecraft);
      Wall.lookAt(minecraft, seen, at);
      // The new rotation goes to the server at once, ahead of the swing. The server still takes up to a tick to
      // aim with it (a swing in the same tick may see the old one), so the player holds still a moment before
      // clicking, as a person does; the test checks on the server's recording what each press hit.
      const player = minecraft.player;
      if (player !== null) {
        minecraft.getConnection()?.send(new RotationPacket(player.getYRot(), player.getXRot(), player.onGround(), player.horizontalCollision));
      }
      yield* Effect.sleep(aimPause);
      const inventory = minecraft.player?.getInventory();
      if (action === "click") KeyMapping.click(minecraft.options.keyAttack.getDefaultKey());
      else inventory?.setSelectedSlot((inventory.getSelectedSlot() + 1) % 9);
      return ActionMessage.Acted({ action, at });
    });
}));

const Actor = Client.component(WallAction).make({ view: () => View.text("") });

/** A bundle that does `action` at `at` once. */
export const act = (action: "click" | "scroll", at: Pixel) => Client.make(Client.mount(Actor, { action, at }).pipe(Effect.provide(Commands)));
