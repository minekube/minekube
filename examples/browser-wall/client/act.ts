import { Client, component, make, mount } from "@minekube/client";
import { Effect } from "effect";
import { View } from "effect/ui";
import type { Pixel } from "../src/BrowserWall.ts";
import { wall } from "./viewer.ts";
import * as Wall from "./wall.ts";
import { Act, ActionMessage, WallAction } from "./WallViewer.ts";

// An action's client half: aim like a player turning their head, then press the attack key or move the hotbar.
const KeyMapping = Java.type("net.minecraft.client.KeyMapping");

const Commands = Act.toLayer(Effect.gen(function* () {
  const { minecraft } = yield* Client;
  return ({ action, at }) =>
    Effect.gen(function* () {
      const seen = yield* wall(minecraft);
      Wall.lookAt(minecraft, seen, at);
      yield* Effect.sleep("200 millis"); // the new rotation reaches the server with the next movement packets
      const inventory = minecraft.player?.getInventory();
      if (action === "click") KeyMapping.click(minecraft.options.keyAttack.getDefaultKey());
      else inventory?.setSelectedSlot((inventory.getSelectedSlot() + 1) % 9);
      return ActionMessage.Acted({ action, at });
    });
}));

const Actor = component(WallAction).make({ view: () => View.text("") });

/** A bundle that does `action` at `at` once. */
export const act = (action: "click" | "scroll", at: Pixel) => make(mount(Actor, { action, at }).pipe(Effect.provide(Commands)));
